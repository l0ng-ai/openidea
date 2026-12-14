//! sbt builds for the sbt tool window: each `build.sbt` build under the project root
//! with the projects its definition declares (`lazy val core = project`,
//! `(project in file("core"))`, `Project("core", file("core"))`), read statically —
//! sbt itself is not started.

use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SbtBuild {
    /// Folder of `build.sbt`, relative to the project root (`""` for the root itself).
    pub dir: String,
    /// The launcher: a `sbt` / `sbtx` script in the build folder, else `sbt` on `PATH`.
    pub command: String,
    /// `sbt.version` of `project/build.properties`.
    pub version: Option<String>,
    /// The root project first, then the declared projects in source order.
    pub projects: Vec<SbtProject>,
    /// When sbt last evaluated this build (Unix ms); `None` before the first Reload.
    #[serde(default)]
    pub synced_at: Option<f64>,
    /// A build file changed since that evaluation.
    #[serde(default)]
    pub stale: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SbtProject {
    /// The project id tasks are scoped with (`core/compile`).
    pub id: String,
    /// Base folder relative to the build folder (`""` for the build's own).
    pub dir: String,
    /// The build's root project: its tasks run unscoped (and aggregate when sbt does).
    pub root: bool,
    /// The external libraries of the last sbt sync; empty until one ran with dependencies.
    #[serde(default)]
    pub dependencies: Vec<SbtDependency>,
    /// The project's test tasks, or null before a sync reported them.
    #[serde(default)]
    #[specta(optional)]
    pub test_tasks: Option<Vec<SbtTestTask>>,
}

/// A test task of a project, as its last sync reported it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SbtTestTask {
    /// The task path scoped with the configuration that runs the tests (`Test/testOnly`,
    /// `MyIT/testOnly` for a custom configuration); run as `<project id>/<path>`,
    /// `core/Test/testOnly`.
    pub path: String,
    /// The source folders of the configuration holding the tests, relative to the opened
    /// project root; empty when the sync did not report the configuration.
    pub source_folders: Vec<String>,
}

/// The sbt builds under `root` (outermost `build.sbt` folders).
pub fn load(root: &Path) -> Vec<SbtBuild> {
    ide_core::project_roots::discover(root, &["build.sbt"])
        .into_iter()
        .filter_map(|dir| load_build(root, &dir))
        .collect()
}

/// The sbt builds of the linked folders: the saved links when there are any
/// (replacing discovery, like Gradle's), else the discovered ones.
pub fn load_linked(root: &Path, settings: &ide_core::settings::SbtSettings) -> Vec<SbtBuild> {
    let Some(dirs) = &settings.linked_projects else {
        return load(root);
    };
    let mut out: Vec<SbtBuild> = Vec::new();
    for dir in dirs {
        if let Some(build) = load_build(root, Path::new(dir))
            && !out.iter().any(|b| b.dir == build.dir)
        {
            out.push(build);
        }
    }
    out
}

fn load_build(root: &Path, dir: &Path) -> Option<SbtBuild> {
    // Linked builds are saved with forward slashes; rebuild the path so the launcher
    // and project folders use the platform's separators.
    let dir: PathBuf = root.join(dir).components().collect();
    let text = std::fs::read_to_string(dir.join("build.sbt")).ok()?;
    let rel = dir.strip_prefix(root).unwrap_or(&dir).to_string_lossy().replace('\\', "/");
    let name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "root".to_owned());
    Some(SbtBuild {
        dir: rel,
        command: launcher(&dir),
        version: build_version(&dir),
        projects: projects(&text, &name),
        synced_at: None,
        stale: false,
    })
}

fn rel(root: &Path, p: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/")
}

/// Checks linked folders have a `build.sbt` and returns the form they are saved in:
/// project-relative with forward slashes inside the root, canonical absolute outside it.
pub fn normalize_linked_projects(root: &Path, dirs: &[String]) -> ide_core::IdeResult<Vec<String>> {
    let root = dunce::canonicalize(root)?;
    let mut out = Vec::new();
    for dir in dirs {
        let path = dunce::canonicalize(root.join(dir))?;
        if !path.is_dir() || !path.join("build.sbt").is_file() {
            return Err(ide_core::IdeError::invalid(format!("No sbt build in {}", path.display())));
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
    match (dunce::canonicalize(root), dunce::canonicalize(root.join(dir))) {
        (Ok(root), Ok(path)) => rel(&root, &path),
        _ => dir.replace('\\', "/"),
    }
}

/// The files sbt reads to define `build` (`dir` absolute): what makes its last evaluation stale.
pub(crate) fn build_files(dir: &Path) -> Vec<PathBuf> {
    let listed = |d: &Path, keep: fn(&str) -> bool| -> Vec<PathBuf> {
        let mut files: Vec<PathBuf> = std::fs::read_dir(d)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_file() && p.file_name().and_then(|n| n.to_str()).is_some_and(keep))
            .collect();
        files.sort();
        files
    };
    let mut out = listed(dir, |n| n.ends_with(".sbt"));
    out.extend(listed(&dir.join("project"), |n| {
        (n.ends_with(".sbt") || n.ends_with(".scala") || n == "build.properties") && n != "metals.sbt"
    }));
    out
}

fn launcher(dir: &Path) -> String {
    for script in ["sbt", "sbtx"] {
        if !cfg!(windows) && dir.join(script).is_file() {
            return format!("./{script}");
        }
    }
    if cfg!(windows) && dir.join("sbt.bat").is_file() {
        return "sbt.bat".to_owned();
    }
    "sbt".to_owned()
}

fn build_version(dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join("project/build.properties")).ok()?;
    text.lines().find_map(|line| {
        let (key, value) = line.split_once('=')?;
        (key.trim() == "sbt.version").then(|| value.trim().to_owned())
    })
}

/// `text` with comments and the contents of string literals blanked (quotes kept),
/// byte for byte, so offsets into it are offsets into `text`.
fn mask(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let blank = |out: &mut String, c: char| {
        if c == '\n' {
            out.push('\n');
        } else {
            out.extend(std::iter::repeat_n(' ', c.len_utf8()));
        }
    };
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' => {
                out.push('"');
                let mut ahead = chars.clone();
                if ahead.next() == Some('"') && ahead.next() == Some('"') {
                    // `"""…"""`: no escapes inside.
                    chars.next();
                    chars.next();
                    out.push_str("\"\"");
                    let mut quotes = 0;
                    for c in chars.by_ref() {
                        quotes = if c == '"' { quotes + 1 } else { 0 };
                        if quotes > 0 {
                            out.push('"')
                        } else {
                            blank(&mut out, c)
                        }
                        if quotes == 3 {
                            break;
                        }
                    }
                    continue;
                }
                while let Some(c) = chars.next() {
                    if c == '"' || c == '\n' {
                        out.push(c);
                        break;
                    }
                    blank(&mut out, c);
                    if c == '\\'
                        && let Some(n) = chars.next()
                    {
                        blank(&mut out, n);
                    }
                }
            }
            '/' if chars.peek() == Some(&'/') => {
                blank(&mut out, c);
                for c in chars.by_ref() {
                    blank(&mut out, c);
                    if c == '\n' {
                        break;
                    }
                }
            }
            '/' if chars.peek() == Some(&'*') => {
                blank(&mut out, c);
                let mut prev = ' ';
                for c in chars.by_ref() {
                    blank(&mut out, c);
                    if prev == '*' && c == '/' {
                        break;
                    }
                    prev = c;
                }
            }
            _ => out.push(c),
        }
    }
    out
}

fn identifier(s: &str) -> Option<(&str, &str)> {
    let s = s.trim_start();
    if let Some(rest) = s.strip_prefix('`') {
        let end = rest.find('`')?;
        return Some((&rest[..end], &rest[end + 1..]));
    }
    let end = s.find(|c: char| !(c.is_alphanumeric() || c == '_')).unwrap_or(s.len());
    (end > 0).then(|| (&s[..end], &s[end..]))
}

/// The string literal at the start of `s` (after spaces), and the rest.
fn string_literal(s: &str) -> Option<(&str, &str)> {
    let rest = s.trim_start().strip_prefix('"')?;
    let end = rest.find('"')?;
    Some((&rest[..end], &rest[end + 1..]))
}

/// The folder of a `file("x")` / `new File("x")` at the start of `s`.
fn file_arg(s: &str) -> Option<&str> {
    let s = s.trim_start();
    let s = s.strip_prefix("file").or_else(|| s.strip_prefix("new File"))?;
    let s = s.trim_start().strip_prefix('(')?;
    string_literal(s).map(|(dir, _)| dir)
}

fn normalize_dir(dir: &str) -> String {
    let dir = dir.trim_start_matches("./").trim_end_matches('/');
    if dir == "." { String::new() } else { dir.to_owned() }
}

/// What a `lazy val <id> = <rhs>` declares: a project and its base folder. `rhs` is
/// masked (see [`mask`]); `original` is the same text unmasked, for the folder names.
fn project_of(id: &str, rhs: &str, original: &str) -> Option<String> {
    let at = |s: &str| original.get(rhs.len() - s.len()..).unwrap_or_default();
    let rhs = rhs.trim_start().trim_start_matches('(').trim_start();
    if let Some(rest) = rhs.strip_prefix("Project") {
        // `Project("id", file("dir"))` / `Project(id = "x", base = file("dir"))`.
        let args = rest.trim_start().strip_prefix('(')?;
        let base = args.find("file(").or_else(|| args.find("new File("))?;
        return file_arg(at(&args[base..])).map(normalize_dir);
    }
    let rest = rhs.strip_prefix("project")?;
    if rest.starts_with(|c: char| c.is_alphanumeric() || c == '_') {
        return None;
    }
    let rest = rest.trim_start();
    let located = rest
        .strip_prefix(".in")
        .and_then(|r| r.trim_start().strip_prefix('('))
        .or_else(|| rest.strip_prefix("in ").or_else(|| rest.strip_prefix("in\t")));
    Some(match located.and_then(|l| file_arg(at(l))) {
        Some(dir) => normalize_dir(dir),
        None => id.to_owned(),
    })
}

/// The projects a build definition declares; `name` is the build folder's name, the id
/// sbt gives an implicit root project.
pub fn projects(text: &str, name: &str) -> Vec<SbtProject> {
    let masked = mask(text);
    let mut out: Vec<SbtProject> = Vec::new();
    let mut from = 0;
    while let Some(found) = masked[from..].find("val ") {
        let at = from + found;
        from = at + 4;
        if masked[..at].chars().last().is_some_and(|c| c.is_alphanumeric() || c == '_') {
            continue;
        }
        let Some((id, tail)) = identifier(&masked[from..]) else { continue };
        let Some(rhs) = tail.trim_start().strip_prefix('=') else { continue };
        if rhs.starts_with('=') || rhs.starts_with('>') {
            continue;
        }
        let Some(dir) = project_of(id, rhs, &text[masked.len() - rhs.len()..]) else { continue };
        if !out.iter().any(|p| p.id == id) {
            out.push(SbtProject {
                id: id.to_owned(),
                root: dir.is_empty(),
                dir,
                dependencies: Vec::new(),
                test_tasks: None,
            });
        }
    }
    match out.iter().position(|p| p.root) {
        Some(i) => {
            let root = out.remove(i);
            out.insert(0, root);
        }
        None => out.insert(
            0,
            SbtProject {
                id: name.to_owned(),
                dir: String::new(),
                root: true,
                dependencies: Vec::new(),
                test_tasks: None,
            },
        ),
    }
    out
}

/// The report plugin's source, compiled into the build's definition for an import only.
const REPORT_PLUGIN: &str = include_str!("sbt-report.scala");

/// Writes the report plugin into `dir` (a temporary folder outside the build) and returns the
/// `.sbt` file to pass with `--addPluginSbtFile`: it adds the plugin source to the build's
/// `project/` sources, so the plugin needs no published artifact.
pub(crate) fn write_report_plugin(dir: &Path) -> std::io::Result<PathBuf> {
    let src = dir.join("src");
    std::fs::create_dir_all(&src)?;
    std::fs::write(src.join("OpenideaReport.scala"), REPORT_PLUGIN)?;
    let literal = src.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
    let sbt = dir.join("openidea.sbt");
    std::fs::write(&sbt, format!("Compile / unmanagedSourceDirectories += file(\"{literal}\")\n"))?;
    Ok(sbt)
}

/// Prefix of the line the plugin prints per evaluated project.
const REPORT_MARKER: &str = "@openidea-model\t";

/// Prefix of the line the plugin prints per project's resolved dependencies.
const DEPS_MARKER: &str = "@openidea-deps\t";

/// One configuration of a reported project, as sbt evaluated it: its folders and whether it is
/// a test configuration (`test` or one extending `test`, as an IntegrationTest usually is).
/// Mirrors Gradle's [`crate::gradle::ReportedSourceSet`](crate::gradle::ReportedSourceSet).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportedSbtConfig {
    /// The configuration's name (`compile`, `test`, `it`, …).
    pub name: String,
    /// Absolute `unmanagedSourceDirectories` of this configuration.
    #[serde(default)]
    pub src: Vec<String>,
    /// Absolute `unmanagedResourceDirectories` of this configuration.
    #[serde(default)]
    pub res: Vec<String>,
    /// Whether this configuration is a test one.
    pub test: bool,
}

/// A project as sbt evaluated it (the import's plugin file).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportedSbtProject {
    /// The project id sbt gave it.
    pub id: String,
    /// Its `organization`; sbt defaults it to the project id, which is what a `dependsOn`
    /// sibling reports as the dependency's group.
    #[serde(default)]
    pub org: String,
    /// Its `version`, as a `dependsOn` sibling reports it.
    #[serde(default)]
    pub version: String,
    /// Absolute, the project's base directory.
    pub base: String,
    /// Absolute `Compile / unmanagedSourceDirectories`.
    #[serde(default)]
    pub main_src: Vec<String>,
    /// Absolute `Test / unmanagedSourceDirectories`.
    #[serde(default)]
    pub test_src: Vec<String>,
    /// Absolute `Compile / unmanagedResourceDirectories`.
    #[serde(default)]
    pub main_res: Vec<String>,
    /// Absolute `Test / unmanagedResourceDirectories`.
    #[serde(default)]
    pub test_res: Vec<String>,
    /// The project's configurations with their folders; empty in caches from before they were
    /// read. Custom configurations (an IntegrationTest) are listed here, not under `main_src`
    /// or `test_src`.
    #[serde(default)]
    pub configs: Vec<ReportedSbtConfig>,
    /// The project's test tasks as task paths scoped with the configuration's identifier
    /// (`Test/testOnly`, and `MyIT/testOnly` for a custom configuration with test settings);
    /// empty in caches from before they were read.
    #[serde(default)]
    pub test_tasks: Vec<String>,
    /// Absolute build output folder.
    #[serde(default)]
    pub target: Option<String>,
}

/// A build's sync cache is local to it, like Gradle's: nested builds cannot collide.
pub fn cache_dir(cache: &Path, build_dir: &str) -> PathBuf {
    let dir = cache.join("sbt");
    if build_dir.is_empty() {
        return dir;
    }
    let hash = build_dir.bytes().fold(0xcbf29ce484222325u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100000001b3));
    dir.join(format!("{hash:016x}"))
}

/// The projects printed by the plugin file; malformed lines are skipped.
pub fn parse_reported_projects(output: &str) -> Vec<ReportedSbtProject> {
    output.lines().filter_map(|l| serde_json::from_str(l.trim_end().strip_prefix(REPORT_MARKER)?).ok()).collect()
}

/// A module of a project's compile or test classpath, as sbt resolved it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SbtDependency {
    /// The Maven group / Ivy organisation.
    pub group: String,
    /// The artifact name, with the Scala version suffix when cross-versioned (`core_2.13`).
    pub name: String,
    /// The resolved version.
    pub version: String,
}

/// The dependency line the plugin printed for one project.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportedSbtDependencies {
    /// The project id sbt gave it.
    pub id: String,
    #[serde(default)]
    pub dependencies: Vec<SbtDependency>,
}

/// The dependencies printed by the plugin file; malformed lines are skipped.
pub fn parse_reported_sbt_dependencies(output: &str) -> Vec<ReportedSbtDependencies> {
    output.lines().filter_map(|l| serde_json::from_str(l.trim_end().strip_prefix(DEPS_MARKER)?).ok()).collect()
}

/// The reported dependencies without the build's own modules: a `dependsOn` sibling is in the
/// update report as a module with the project's org, id and version, and the tool window lists
/// it as a project, not as a library.
pub fn external_dependencies(
    deps: &[ReportedSbtDependencies],
    projects: &[ReportedSbtProject],
) -> Vec<ReportedSbtDependencies> {
    let own = |p: &ReportedSbtProject, d: &SbtDependency| {
        strip_scala_suffix(&d.name) == p.id && d.group == p.org && d.version == p.version
    };
    deps.iter()
        .map(|d| ReportedSbtDependencies {
            id: d.id.clone(),
            dependencies: d.dependencies.iter().filter(|dep| !projects.iter().any(|p| own(p, dep))).cloned().collect(),
        })
        .collect()
}

/// `core_2.12` gives `core`; a name without a numeric suffix is unchanged.
fn strip_scala_suffix(name: &str) -> &str {
    match name.rfind('_') {
        Some(i) if !name[i + 1..].is_empty() && name[i + 1..].bytes().all(|b| b.is_ascii_digit() || b == b'.') => {
            &name[..i]
        }
        _ => name,
    }
}

/// Source roots of the reported projects: `(absolute folder, role, absolute folder of its
/// project)`; a folder shared by two roles keeps the first one, as for Gradle.
pub fn reported_source_roots(reported: &[ReportedSbtProject]) -> Vec<(PathBuf, crate::gradle::ReportedRoot, PathBuf)> {
    let mut out: Vec<(PathBuf, crate::gradle::ReportedRoot, PathBuf)> = Vec::new();
    for p in reported {
        let base = PathBuf::from(&p.base);
        let mut add = |dir: &str, kind: crate::gradle::ReportedRoot| {
            let dir = PathBuf::from(dir);
            if !out.iter().any(|(d, _, _)| *d == dir) {
                out.push((dir, kind, base.clone()));
            }
        };
        for dir in &p.main_src {
            add(dir, crate::gradle::ReportedRoot::Source);
        }
        for dir in &p.test_src {
            add(dir, crate::gradle::ReportedRoot::Test);
        }
        for dir in &p.main_res {
            add(dir, crate::gradle::ReportedRoot::Resources);
        }
        for dir in &p.test_res {
            add(dir, crate::gradle::ReportedRoot::TestResources);
        }
        // The build folder of every project is excluded, as for Gradle.
        if let Some(target) = &p.target {
            add(target, crate::gradle::ReportedRoot::Excluded);
        }
    }
    out
}

/// Records on each project of `build` the test tasks the sync reported for it (matched by
/// project id); projects the sync did not report keep none.
pub fn merge_test_tasks(build: &mut SbtBuild, reported: &[ReportedSbtProject], root: &Path) {
    for p in &mut build.projects {
        if let Some(r) = reported.iter().find(|r| r.id == p.id) {
            p.test_tasks = Some(test_tasks(root, r));
        }
    }
}

/// The test tasks one reported project has: each task path scoped with the configuration
/// that runs the tests, with the source folders of that configuration.
fn test_tasks(root: &Path, p: &ReportedSbtProject) -> Vec<SbtTestTask> {
    let mut out: Vec<SbtTestTask> = Vec::new();
    for path in &p.test_tasks {
        // The path's prefix is the configuration's identifier, the name it is defined with in
        // the build definition (`lazy val MyIT = config("myit")` gives `MyIT`); the
        // configurations are reported by their names, which differ only in case for the usual
        // spelling. A task whose configuration is not reported keeps its path, without folders.
        let source_folders = path
            .rsplit_once('/')
            .and_then(|(config, _)| p.configs.iter().find(|c| c.name.eq_ignore_ascii_case(config)))
            .map(|c| c.src.iter().map(|dir| rel(root, Path::new(dir))).collect())
            .unwrap_or_default();
        out.push(SbtTestTask { path: path.clone(), source_folders });
    }
    out
}

/// `dir` relative to `root`, as Gradle's reported folders are.
fn rel(root: &Path, dir: &Path) -> String {
    dir.strip_prefix(root).unwrap_or(dir).to_string_lossy().replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(text: &str) -> Vec<(String, String, bool)> {
        projects(text, "shop").into_iter().map(|p| (p.id, p.dir, p.root)).collect()
    }

    #[test]
    fn single_project_builds_have_an_implicit_root() {
        assert_eq!(
            ids("ThisBuild / scalaVersion := \"3.3.4\"\nname := \"shop\"\n"),
            [("shop".into(), "".into(), true)]
        );
    }

    #[test]
    fn declared_projects_and_their_folders() {
        let text = r#"
// lazy val commented = project
lazy val root = (project in file("."))
  .aggregate(core, `web-app`, util)
  .settings(name := "shop")

lazy val core = project
lazy val `web-app` = (project in file("modules/web")).dependsOn(core)
lazy val util = project.in(file("libs/util/"))
lazy val legacy = Project("legacy", file("old"))
/* lazy val hidden = project */
val description = "lazy val fake = project"
lazy val projectSettings = Seq(scalacOptions += "-deprecation")
"#;
        assert_eq!(
            ids(text),
            [
                ("root".into(), "".into(), true),
                ("core".into(), "core".into(), false),
                ("web-app".into(), "modules/web".into(), false),
                ("util".into(), "libs/util".into(), false),
                ("legacy".into(), "old".into(), false),
            ]
        );
    }

    #[test]
    fn a_root_declared_last_is_listed_first() {
        let text = "lazy val api = project\nlazy val all = (project in file(\".\")).aggregate(api)\n";
        assert_eq!(ids(text), [("all".into(), "".into(), true), ("api".into(), "api".into(), false)]);
    }

    #[test]
    fn builds_are_found_with_their_launcher_and_version() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("svc/project")).unwrap();
        std::fs::create_dir_all(root.join("svc/core")).unwrap();
        std::fs::write(root.join("svc/build.sbt"), "lazy val core = project\n").unwrap();
        // A project's own build.sbt is part of the outer build.
        std::fs::write(root.join("svc/core/build.sbt"), "libraryDependencies += \"a\" % \"b\" % \"1\"\n").unwrap();
        std::fs::write(root.join("svc/project/build.properties"), "sbt.version = 1.10.7\n").unwrap();
        let builds = load(root);
        assert_eq!(builds.len(), 1);
        let b = &builds[0];
        assert_eq!((b.dir.as_str(), b.command.as_str(), b.version.as_deref()), ("svc", "sbt", Some("1.10.7")));
        assert_eq!(b.projects.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["svc", "core"]);
    }

    #[test]
    fn linked_builds_come_from_the_settings_and_their_folders_are_validated() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for dir in ["a", "b"] {
            std::fs::create_dir(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("build.sbt"), "").unwrap();
        }
        assert_eq!(
            load_linked(root, &Default::default()).iter().map(|b| b.dir.as_str()).collect::<Vec<_>>(),
            ["a", "b"]
        );
        let settings = ide_core::settings::SbtSettings {
            linked_projects: Some(vec!["b".into(), "./b".into(), "a".into()]),
            ..Default::default()
        };
        assert_eq!(load_linked(root, &settings).iter().map(|b| b.dir.as_str()).collect::<Vec<_>>(), ["b", "a"]);
        let unlinked = ide_core::settings::SbtSettings { linked_projects: Some(vec![]), ..Default::default() };
        assert!(load_linked(root, &unlinked).is_empty());
        assert!(normalize_linked_projects(root, &["missing".into()]).is_err());
        let err = normalize_linked_projects(root, &["".into()]).unwrap_err();
        assert!(err.message.contains("No sbt build"), "{}", err.message);
    }

    #[test]
    fn a_linked_build_outside_the_root_keeps_its_absolute_dir() {
        let temp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(temp.path()).unwrap();
        let root = base.join("workspace");
        let outside = base.join("elsewhere");
        for dir in [&root, &outside] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("build.sbt"), "").unwrap();
        }
        std::fs::create_dir_all(root.join("svc")).unwrap();
        std::fs::write(root.join("svc/build.sbt"), "").unwrap();
        let saved = normalize_linked_projects(&root, &["svc".into(), "../elsewhere".into()]).unwrap();
        let outside_key = outside.to_string_lossy().replace('\\', "/");
        assert_eq!(saved, ["svc".to_owned(), outside_key.clone()]);
        let settings = ide_core::settings::SbtSettings { linked_projects: Some(saved), ..Default::default() };
        let builds = load_linked(&root, &settings);
        let dirs: Vec<&str> = builds.iter().map(|b| b.dir.as_str()).collect();
        assert!(dirs.contains(&"svc"), "{dirs:?}");
        assert!(dirs.contains(&outside_key.as_str()), "{dirs:?}");
        // Every loaded build resolves back to its own build.sbt.
        for b in &builds {
            assert!(root.join(&b.dir).join("build.sbt").is_file(), "{}", b.dir);
        }
    }

    #[test]
    fn a_path_from_the_ui_finds_the_saved_link() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        let external = temp.path().join("external");
        for dir in [root.join("a"), external.clone()] {
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("build.sbt"), "").unwrap();
        }
        let native = |p: &Path| p.to_string_lossy().into_owned();
        // Saved by linking; unlinking may send a native, absolute or non-canonical spelling.
        for (dir, sent) in [
            ("a", native(&root.join("a"))),
            ("a", "a".to_owned()),
            ("a", native(&root.join("a").join("..").join("a"))),
            ("../external", native(&external)),
        ] {
            let saved = normalize_linked_projects(&root, &[dir.into()]).unwrap();
            assert_eq!(linked_project_key(&root, &sent), saved[0], "{sent}");
        }
        // A folder deleted since it was linked still matches its saved entry.
        assert_eq!(linked_project_key(&root, r"gone\build"), "gone/build");
    }

    #[test]
    fn reported_projects_parse_from_marker_lines_only() {
        let output = "[info] welcome to sbt 1.10.7\n\
            @openidea-model\t{\"id\":\"core\",\"base\":\"/p/core\",\"mainSrc\":[\"/p/core/src/main/scala\"],\"target\":\"/p/core/target\"}\n\
            [warn] noisy line\n\
            @openidea-model\t{not json\n\
            @openidea-model\t{\"id\":\"web\",\"base\":\"/p/web\"}\n";
        let projects = parse_reported_projects(output);
        assert_eq!(projects.len(), 2);
        assert_eq!(projects[0].id, "core");
        assert_eq!(projects[0].main_src, ["/p/core/src/main/scala"]);
        assert_eq!(projects[0].target.as_deref(), Some("/p/core/target"));
        assert_eq!(projects[1].id, "web");
        assert!(projects[1].main_src.is_empty());
        assert_eq!(projects[1].target, None);
    }

    #[test]
    fn reported_configs_carry_custom_test_configurations() {
        // The plugin lists every configuration of the project: `it` is an IntegrationTest
        // configuration, a test one because it extends `test`.
        let output = "@openidea-model\t{\"id\":\"core\",\"base\":\"/p/core\",\
            \"configs\":[\
                {\"name\":\"compile\",\"src\":[\"/p/core/src/main/scala\"],\"res\":[],\"test\":false},\
                {\"name\":\"it\",\"src\":[\"/p/core/src/it/scala\"],\"res\":[\"/p/core/src/it/resources\"],\"test\":true},\
                {\"name\":\"test\",\"src\":[\"/p/core/src/test/scala\"],\"res\":[],\"test\":true}\
            ]}\n";
        let projects = parse_reported_projects(output);
        assert_eq!(projects.len(), 1);
        let names: Vec<&str> = projects[0].configs.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["compile", "it", "test"]);
        let it = projects[0].configs.iter().find(|c| c.name == "it").unwrap();
        assert!(it.test, "a configuration extending test is a test configuration");
        assert!(!projects[0].configs[0].test);
        assert_eq!(it.src, ["/p/core/src/it/scala"]);
        assert_eq!(it.res, ["/p/core/src/it/resources"]);
        // A line without configurations (an older plugin) reads as none.
        let old = parse_reported_projects("@openidea-model\t{\"id\":\"core\",\"base\":\"/p/core\"}\n");
        assert!(old[0].configs.is_empty());
    }

    #[test]
    fn reported_test_tasks_parse_from_marker_lines() {
        let output = "@openidea-model\t{\"id\":\"core\",\"base\":\"/p/core\",\
            \"testTasks\":[\"MyIT/testOnly\",\"Test/testOnly\"]}\n\
            @openidea-model\t{\"id\":\"web\",\"base\":\"/p/web\"}\n";
        let projects = parse_reported_projects(output);
        assert_eq!(projects.len(), 2);
        assert_eq!(projects[0].test_tasks, ["MyIT/testOnly", "Test/testOnly"]);
        // A line without test tasks (an older plugin) parses as none.
        assert!(projects[1].test_tasks.is_empty());
    }

    #[test]
    fn test_tasks_carry_the_source_folders_of_their_configuration() {
        let root = Path::new("/ws");
        // As the plugin prints a project with a custom test configuration: the task path is
        // scoped with the configuration's identifier, the configurations list names it.
        let reported = parse_reported_projects(
            "@openidea-model\t{\"id\":\"core\",\"base\":\"/ws/core\",\"configs\":[\
                {\"name\":\"compile\",\"src\":[\"/ws/core/src/main/scala\"],\"res\":[],\"test\":false},\
                {\"name\":\"test\",\"src\":[\"/ws/core/src/test/scala\"],\"res\":[],\"test\":true},\
                {\"name\":\"myit\",\"src\":[\"/ws/core/src/myit/scala\"],\"res\":[],\"test\":true}\
            ],\"testTasks\":[\"MyIT/testOnly\",\"Test/testOnly\"]}\n",
        )
        .remove(0);
        let task = |path: &str, folders: &[&str]| SbtTestTask {
            path: path.into(),
            source_folders: folders.iter().map(|f| (*f).into()).collect(),
        };
        // The identifier differs from the configuration's name only in case; the folders are
        // relative to the opened project root, as Gradle's are.
        assert_eq!(
            test_tasks(root, &reported),
            [task("MyIT/testOnly", &["core/src/myit/scala"]), task("Test/testOnly", &["core/src/test/scala"]),]
        );
        // A task whose configuration the sync did not report keeps its path, without folders.
        let unknown = parse_reported_projects(
            "@openidea-model\t{\"id\":\"core\",\"base\":\"/ws/core\",\"testTasks\":[\"Other/testOnly\"]}\n",
        )
        .remove(0);
        assert_eq!(test_tasks(root, &unknown), [task("Other/testOnly", &[])]);
    }

    #[test]
    fn reported_dependencies_parse_from_marker_lines_only() {
        let output = "[info] welcome to sbt 1.10.7\n\
            @openidea-deps\t{\"id\":\"core\",\"dependencies\":[{\"group\":\"org.scala-lang\",\"name\":\"scala-library\",\"version\":\"2.13.16\"}]}\n\
            [warn] noisy line\n\
            @openidea-deps\t{not json\n\
            @openidea-deps\t{\"id\":\"web\"}\n";
        let deps = parse_reported_sbt_dependencies(output);
        assert_eq!(deps.len(), 2);
        assert_eq!(deps[0].id, "core");
        assert_eq!(deps[0].dependencies[0].group, "org.scala-lang");
        assert_eq!(deps[0].dependencies[0].name, "scala-library");
        assert_eq!(deps[0].dependencies[0].version, "2.13.16");
        assert_eq!(deps[1].id, "web");
        assert!(deps[1].dependencies.is_empty());
    }

    #[test]
    fn external_dependencies_drop_the_builds_own_modules() {
        let dep = |group: &str, name: &str, version: &str| SbtDependency {
            group: group.into(),
            name: name.into(),
            version: version.into(),
        };
        let projects = [
            ReportedSbtProject {
                id: "core".into(),
                org: "com.acme".into(),
                version: "1.0".into(),
                base: "/p/core".into(),
                ..Default::default()
            },
            ReportedSbtProject {
                id: "bench".into(),
                org: "bench".into(),
                version: "1.0".into(),
                base: "/p/b".into(),
                ..Default::default()
            },
        ];
        let deps = [ReportedSbtDependencies {
            id: "bench".into(),
            dependencies: vec![
                // Kept: an external library, and one whose name ends in a Scala suffix but is
                // not a module of this build.
                dep("org.scala-lang", "scala-library", "2.13.16"),
                dep("org.example", "scala-xml_2.13", "2.3.0"),
                // Dropped: the `dependsOn` sibling, reported with core's org, id and version.
                dep("com.acme", "core_2.13", "1.0"),
            ],
        }];
        let out = external_dependencies(&deps, &projects);
        let names: Vec<&str> = out[0].dependencies.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, ["scala-library", "scala-xml_2.13"]);
    }

    #[test]
    fn the_scala_version_suffix_is_stripped_only_from_numeric_endings() {
        assert_eq!(strip_scala_suffix("core_2.13"), "core");
        assert_eq!(strip_scala_suffix("core_2.13.5"), "core");
        assert_eq!(strip_scala_suffix("java-diff-utils"), "java-diff-utils");
        assert_eq!(strip_scala_suffix("core_"), "core_");
        assert_eq!(strip_scala_suffix("core_x2"), "core_x2");
    }

    #[test]
    fn reported_source_roots_map_roles_and_exclude_targets() {
        use crate::gradle::ReportedRoot as R;
        let projects = parse_reported_projects(
            "@openidea-model\t{\"id\":\"core\",\"base\":\"/p/core\",\"mainSrc\":[\"/p/core/src/main/scala\"],\"testSrc\":[\"/p/core/src/test/scala\"],\"mainRes\":[\"/p/core/src/main/resources\"],\"testRes\":[\"/p/core/src/test/resources\"],\"target\":\"/p/core/target\"}\n",
        );
        assert_eq!(
            reported_source_roots(&projects),
            [
                (Path::new("/p/core/src/main/scala").into(), R::Source, Path::new("/p/core").into()),
                (Path::new("/p/core/src/test/scala").into(), R::Test, Path::new("/p/core").into()),
                (Path::new("/p/core/src/main/resources").into(), R::Resources, Path::new("/p/core").into()),
                (Path::new("/p/core/src/test/resources").into(), R::TestResources, Path::new("/p/core").into()),
                (Path::new("/p/core/target").into(), R::Excluded, Path::new("/p/core").into()),
            ]
        );
        // A folder shared by two projects keeps the first project's ownership.
        let shared = parse_reported_projects(
            "@openidea-model\t{\"id\":\"a\",\"base\":\"/p/a\",\"mainSrc\":[\"/p/shared\"]}\n\
             @openidea-model\t{\"id\":\"b\",\"base\":\"/p/b\",\"testSrc\":[\"/p/shared\"]}\n",
        );
        let roots = reported_source_roots(&shared);
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0].1, R::Source);
        assert_eq!(roots[0].2, Path::new("/p/a"));
    }
}
