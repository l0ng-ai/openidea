//! JetBrains run configurations (PyCharm, WebStorm, IntelliJ IDEA): the shared `.run/**/*.run.xml`
//! files, `.idea/runConfigurations/**/*.xml`, and the `RunManager` of `.idea/workspace.xml` without
//! its templates (`default="true"`) and temporary configurations. A configuration found in more
//! than one place is taken from the first, in that order.
//!
//! Python, Django server, Django tests, pytest, npm, Jest, Vitest, Node.js, Shell Script,
//! Application, JAR Application, Spring Boot, JUnit, Maven, Gradle, Go Application / Go Test,
//! Flutter, Docker (Dockerfile, Docker Image, Docker Compose) and compound configurations become
//! the matching kinds; other types are skipped with their type.
//! Of the Before launch steps, builds, other configurations, Maven goals, Gradle tasks and npm
//! scripts are converted; the others are reported as left out.
//! `$PROJECT_DIR$` (and `$MODULE_DIR$`, `$MODULE_WORKING_DIR$`, `$ModuleFileDir$`, `$ContentRoot$`,
//! `$ProjectFileDir$`, all the project directory here) and `$USER_HOME$` are replaced; another
//! path variable skips the configuration.
//!
//! These files are read in the opened folder and in the IDEA projects inside it, up to
//! [`NESTED_DEPTH`] levels down (a folder holding several repositories, each with its own
//! `.run`). The project directory of a nested one is its own folder.

use super::{
    Entry, Found, Origin, SkipReason, command_name, config, dart_package, env_var, flutter_run, join_args, normalize,
    path_from, project_python, relative_to, working_dir,
};
use crate::{BeforeLaunchTask, BuildPolicy, RunConfig};
use ide_core::IdeResult;
use quick_xml::{Reader, XmlVersion, events::Event};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// How far below the opened folder the IDEA projects whose run configurations are read can be.
const NESTED_DEPTH: usize = 2;

/// Maximum subfolder depth scanned inside `.run/` and `.idea/runConfigurations/`.
const RUN_DIR_DEPTH: usize = 8;

/// Folders never searched for nested IDEA projects: build output and dependencies.
const SKIPPED_DIRS: [&str; 7] = ["node_modules", "target", "build", "out", "dist", "vendor", "venv"];

/// A file of run configurations, with the name the summary gives it and the IDEA project
/// directory it belongs to.
pub(crate) struct RunFile {
    pub label: String,
    pub path: PathBuf,
    pub project_dir: PathBuf,
    /// `.idea/workspace.xml`: its configurations are in `RunManager`.
    workspace: bool,
}

/// The files read, in order of precedence: the opened folder's first, then those of the IDEA
/// projects inside it.
pub(crate) fn files(root: &Path) -> Vec<RunFile> {
    let mut out = project_files(root, root);
    for dir in nested_projects(root) {
        out.extend(project_files(root, &dir));
    }
    out
}

/// Folders below `root` (sorted, shallowest first) that hold a `.run` or `.idea` folder.
fn nested_projects(root: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut level = vec![root.to_path_buf()];
    for _ in 0..NESTED_DEPTH {
        let mut next = Vec::new();
        for dir in &level {
            let Ok(read) = std::fs::read_dir(dir) else { continue };
            let mut children: Vec<PathBuf> = read
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .filter(|e| {
                    let name = e.file_name();
                    let name = name.to_string_lossy();
                    !name.starts_with('.') && !SKIPPED_DIRS.contains(&name.as_ref())
                })
                .map(|e| e.path())
                .collect();
            children.sort();
            for child in children {
                if child.join(".run").is_dir() || child.join(".idea").is_dir() {
                    found.push(child.clone());
                }
                next.push(child);
            }
        }
        level = next;
    }
    found
}

/// The run configuration files of the IDEA project in `dir`, labelled relative to `root`.
fn project_files(root: &Path, dir: &Path) -> Vec<RunFile> {
    let prefix = match dir.strip_prefix(root) {
        Ok(rel) if !rel.as_os_str().is_empty() => format!("{}/", rel.to_string_lossy().replace('\\', "/")),
        _ => String::new(),
    };
    let file = |label: String, path: PathBuf, workspace: bool| RunFile {
        label: format!("{prefix}{label}"),
        path,
        project_dir: dir.to_path_buf(),
        workspace,
    };
    let mut out = Vec::new();
    for (sub, suffix) in [(".run", ".run.xml"), (".idea/runConfigurations", ".xml")] {
        let base = dir.join(sub);
        let mut found = Vec::new();
        collect_run_xml(&base, suffix, 0, &mut found);
        // Shallowest first, then relative path, so top-level `.run/*.run.xml` keeps precedence.
        found.sort_by(|(da, ra, _), (db, rb, _)| da.cmp(db).then_with(|| ra.cmp(rb)));
        for (_, rel, p) in found {
            out.push(file(format!("{sub}/{rel}"), p, false));
        }
    }
    // IDEA writes a workspace.xml in every project it opens: it counts only with configurations to import.
    let workspace = dir.join(".idea/workspace.xml");
    let has_configurations = std::fs::read_to_string(&workspace).is_ok_and(|text| {
        text.contains("RunManager")
            && parse(&text).map_or(true, |doc| configurations(&doc, "RunManager").next().is_some())
    });
    if has_configurations {
        out.push(file(".idea/workspace.xml".into(), workspace, true));
    }
    out
}

/// Collects XML configuration files under `root` (including non-hidden subdirectories, without
/// following directory symlinks) as `(depth, relative_label, path)`.
fn collect_run_xml(root: &Path, suffix: &str, depth: usize, out: &mut Vec<(usize, String, PathBuf)>) {
    fn walk(base: &Path, dir: &Path, suffix: &str, depth: usize, out: &mut Vec<(usize, String, PathBuf)>) {
        let Ok(read) = std::fs::read_dir(dir) else { return };
        for entry in read.flatten() {
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            let path = entry.path();
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                if depth < RUN_DIR_DEPTH && !name_str.starts_with('.') {
                    walk(base, &path, suffix, depth + 1, out);
                }
            } else if path.is_file() && name_str.ends_with(suffix) {
                let rel = path
                    .strip_prefix(base)
                    .map(|r| r.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_else(|_| name_str.into_owned());
                out.push((depth, rel, path));
            }
        }
    }
    walk(root, root, suffix, depth, out);
}

/// The configurations of `manager` (`RunManager` in workspace.xml), without IDEA's templates for
/// new configurations. Temporary configurations stay: IDEA writes them to workspace.xml and keeps
/// them there across sessions, and for Spring Boot and similar types they may be the only copy.
fn configurations<'a>(doc: &'a El, manager: &'a str) -> impl Iterator<Item = &'a El> {
    std::iter::once(doc)
        .chain(doc.children.iter())
        .filter(move |c| c.name == "component" && c.attr("name") == Some(manager))
        .flat_map(|component| component.children_named("configuration"))
        .filter(|c| c.attr("default") != Some("true"))
}

pub(crate) fn entries(root: &Path, env: &BTreeMap<String, String>) -> IdeResult<Vec<Entry>> {
    let windows = cfg!(windows);
    let homes = if windows { ["USERPROFILE", "HOME"] } else { ["HOME", "USERPROFILE"] };
    let home = homes.into_iter().find_map(|k| env_var(env, k, windows));
    let root = normalize(root);
    let mut out = Vec::new();
    for RunFile { label, path, project_dir, workspace } in files(&root) {
        let project_dir = normalize(&project_dir);
        let cx = Cx {
            root: &root,
            project_dir: &project_dir,
            home: home.clone(),
            modules: module_count(&project_dir),
            machine_values: Cell::new(false),
        };
        let doc = std::fs::read_to_string(&path).map_err(|e| e.to_string()).and_then(|text| parse(&text));
        let doc = match doc {
            Ok(doc) => doc,
            Err(detail) => {
                out.push(Entry { name: label, result: Err(SkipReason::InvalidFile { detail }) });
                continue;
            }
        };
        let manager = if workspace { "RunManager" } else { "ProjectRunConfigurationManager" };
        out.extend(configurations(&doc, manager).map(|c| cx.entry(c)));
    }
    Ok(out)
}

// ------------------------------------------------------------------------- XML

/// An element of the file, with its attributes (values unescaped) and child elements.
#[derive(Debug, Default)]
struct El {
    name: String,
    attrs: Vec<(String, String)>,
    children: Vec<El>,
}

impl El {
    fn attr(&self, key: &str) -> Option<&str> {
        self.attrs.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }

    fn child(&self, name: &str) -> Option<&El> {
        self.children.iter().find(|c| c.name == name)
    }

    fn children_named<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a El> {
        self.children.iter().filter(move |c| c.name == name)
    }

    /// `<option name="KEY">` direct child element, whether scalar (`value="…"`) or structured (`<list>`).
    fn option_el(&self, key: &str) -> Option<&El> {
        self.children_named("option").find(|o| o.attr("name") == Some(key))
    }

    /// `<option name="KEY" value="…"/>`, a direct child.
    fn option(&self, key: &str) -> Option<&str> {
        self.option_el(key).and_then(|o| o.attr("value"))
    }

    /// `<KEY value="…"/>` (the WebStorm types write their fields so).
    fn value(&self, key: &str) -> Option<&str> {
        self.child(key).and_then(|c| c.attr("value"))
    }

    fn flag(&self, key: &str) -> bool {
        self.option(key) == Some("true")
    }
}

fn parse(xml: &str) -> Result<El, String> {
    let mut reader = Reader::from_str(xml);
    let mut stack: Vec<El> = vec![El::default()];
    loop {
        let event = reader.read_event().map_err(|e| e.to_string())?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let mut el = El { name: tag.name().as_ref().to_owned(), ..El::default() };
                for a in tag.attributes() {
                    let a = a.map_err(|e| e.to_string())?;
                    let value = a.normalized_value(XmlVersion::Implicit1_0).map_err(|e| e.to_string())?;
                    el.attrs.push((a.key.as_ref().to_owned(), value.into_owned()));
                }
                if matches!(event, Event::Start(_)) {
                    stack.push(el);
                } else if let Some(parent) = stack.last_mut() {
                    parent.children.push(el);
                }
            }
            Event::End(_) => {
                let el = stack.pop().ok_or("unbalanced element")?;
                stack.last_mut().ok_or("unbalanced element")?.children.push(el);
            }
            Event::Eof => break,
            _ => {}
        }
    }
    let mut document = stack.pop().filter(|_| stack.is_empty()).ok_or("unclosed element")?;
    document.children.pop().ok_or_else(|| "no root element".to_owned())
}

// ------------------------------------------------------------------- mapping

const PYTHON: &str = "PythonConfigurationType";
const DJANGO_SERVER: &str = "Python.DjangoServer";
const DJANGO_TESTS: &str = "DjangoTestsConfigurationType";
const PYTHON_TESTS: &str = "tests";
const NPM: &str = "js.build_tools.npm";
const JEST: &str = "JavaScriptTestRunnerJest";
const VITEST: &str = "JavaScriptTestRunnerVitest";
const NODE: &str = "NodeJSConfigurationType";
const SHELL: &str = "ShConfigurationType";
const COMPOUND: &str = "CompoundRunConfigurationType";
const APPLICATION: &str = "Application";
const JAR_APPLICATION: &str = "JarApplication";
const SPRING_BOOT: &str = "SpringBootApplicationConfigurationType";
const JUNIT: &str = "JUnit";
const MAVEN: &str = "MavenRunConfiguration";
const GRADLE: &str = "GradleRunConfiguration";
const GO_APPLICATION: &str = "GoApplicationRunConfiguration";
const GO_TEST: &str = "GoTestRunConfiguration";
const FLUTTER: &str = "FlutterRunConfigurationType";
const DOCKER: &str = "docker-deploy";

type Res<T> = Result<T, SkipReason>;

/// What a `$NAME$` that isn't a known path macro does.
#[derive(Clone, Copy, PartialEq)]
enum Unknown {
    /// Skips the configuration: a path variable defined in the IDE, with no value here.
    Skip,
    /// Stays as written: script text, where `$` belongs to the shell.
    Keep,
}

struct Cx<'a> {
    /// The opened folder: the configurations' paths are relative to it.
    root: &'a Path,
    /// The IDEA project the configuration comes from: `$PROJECT_DIR$`, and the default working
    /// directory. The opened folder or a project inside it.
    project_dir: &'a Path,
    home: Option<String>,
    /// Modules `.idea/modules.xml` lists. `$MODULE_DIR$` is the module's content root: the project
    /// directory in a single-module project, unknown here with several.
    modules: usize,
    /// The configuration being converted used `$USER_HOME$`: its values belong to this machine.
    machine_values: Cell<bool>,
}

/// A JSON string as the pytest configuration stores its `_new_*` fields (`"\"tests\""`).
fn json_string(raw: &str) -> String {
    serde_json::from_str::<String>(raw).unwrap_or_else(|_| raw.to_owned())
}

/// A command line the run configuration forms parse back into `args` (`formatArgs` in the UI):
/// single quotes only where needed.
fn format_args(args: &[String]) -> String {
    let quote = |a: &String| {
        if a.is_empty() {
            "''".to_owned()
        } else if a.chars().any(|c| c.is_whitespace() || "'\"\\$`".contains(c)) {
            format!("'{}'", a.replace('\'', "'\\''"))
        } else {
            a.clone()
        }
    };
    args.iter().map(quote).collect::<Vec<_>>().join(" ")
}

/// Regex-escaped for Jest / Vitest `-t`.
fn regex_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if r"\^$.|?*+()[]{}".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

impl Cx<'_> {
    /// Replaces the path macros in `s`; another `$NAME$` skips the configuration.
    fn expand(&self, s: &str) -> Res<String> {
        self.expand_with(s, Unknown::Skip)
    }

    /// Replaces the path macros in `s`, which IDEA writes in every option of a configuration
    /// (script text included); `unknown` says what another `$NAME$` does.
    fn expand_with(&self, s: &str, unknown: Unknown) -> Res<String> {
        let mut out = String::with_capacity(s.len());
        let mut rest = s;
        while let Some(start) = rest.find('$') {
            let after = &rest[start + 1..];
            let len =
                after.find('$').filter(|&n| n > 0 && after[..n].chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
            let Some(len) = len else {
                out.push_str(&rest[..=start]);
                rest = after;
                continue;
            };
            out.push_str(&rest[..start]);
            let name = &after[..len];
            let value = match name {
                "PROJECT_DIR" | "ContentRoot" | "ProjectFileDir" => self.project_dir.to_string_lossy().into_owned(),
                // Which module's directory is unknown here when there are several.
                "MODULE_DIR" | "MODULE_WORKING_DIR" | "ModuleFileDir" if self.modules > 1 => {
                    return Err(SkipReason::SeveralModules { variable: format!("${name}$") });
                }
                "MODULE_DIR" | "MODULE_WORKING_DIR" | "ModuleFileDir" => {
                    self.project_dir.to_string_lossy().into_owned()
                }
                "USER_HOME" => {
                    self.machine_values.set(true);
                    self.home.clone().ok_or(SkipReason::PathVariable { variable: format!("${name}$") })?
                }
                _ => match unknown {
                    Unknown::Skip => return Err(SkipReason::PathVariable { variable: format!("${name}$") }),
                    Unknown::Keep => format!("${name}$"),
                },
            };
            out.push_str(&value);
            rest = &after[len + 1..];
        }
        out.push_str(rest);
        Ok(out)
    }

    fn text(&self, value: Option<&str>) -> Res<Option<String>> {
        match value.map(str::trim) {
            Some(v) if !v.is_empty() => self.expand(v).map(Some),
            _ => Ok(None),
        }
    }

    /// A filesystem path: expand IDEA's macros before converting a file URL.
    fn path(&self, value: Option<&str>) -> Res<Option<String>> {
        Ok(self.text(value)?.map(|v| file_url_path(&v)))
    }

    /// Words of a parameters field, split like IDEA's `ParametersListUtil.parse`.
    fn words(&self, value: Option<&str>) -> Res<Vec<String>> {
        self.words_quoted(value, Quotes::Double)
    }

    fn words_quoted(&self, value: Option<&str>, quotes: Quotes) -> Res<Vec<String>> {
        Ok(self.text(value)?.map(|v| parse_params(&v, quotes)).unwrap_or_default())
    }

    /// Words of a command line, paths inside the project relative to `dir`.
    fn args(&self, value: Option<&str>, dir: &Path) -> Res<Vec<String>> {
        self.args_quoted(value, Quotes::Double, dir)
    }

    fn args_quoted(&self, value: Option<&str>, quotes: Quotes, dir: &Path) -> Res<Vec<String>> {
        Ok(self
            .words_quoted(value, quotes)?
            .into_iter()
            .map(|a| path_from(self.root, file_url_path(&a), dir))
            .collect())
    }

    /// The working directory (absolute) and the configuration's `cwd`.
    fn cwd(&self, value: Option<&str>) -> Res<(PathBuf, Option<PathBuf>)> {
        Ok(match self.path(value)? {
            // A relative one is in the project directory, as the default is.
            Some(dir) => working_dir(self.root, &self.project_dir.join(dir).to_string_lossy()),
            None => working_dir(self.root, &self.project_dir.to_string_lossy()),
        })
    }

    /// `rel` (relative to the project directory, `""` for itself) relative to the opened folder.
    fn in_root(&self, rel: &str) -> String {
        let dir = if rel.is_empty() { self.project_dir.to_path_buf() } else { self.project_dir.join(rel) };
        match dir.strip_prefix(self.root) {
            Ok(r) => r.to_string_lossy().replace('\\', "/"),
            Err(_) => dir.to_string_lossy().into_owned(),
        }
    }

    fn entry(&self, c: &El) -> Entry {
        let name = c.attr("name").unwrap_or_default().trim().to_owned();
        self.machine_values.set(false);
        let result = if name.is_empty() { Err(SkipReason::Invalid) } else { self.convert(&name, c) };
        let result = result.map(|mut found| {
            if let Some(method) = c.child("method") {
                self.before_launch(method, &mut found);
            }
            // Values of this machine (its home) stay out of the shared run.toml.
            found.config.extras.local = self.machine_values.get();
            if let Some(folder) = c.attr("folderName").filter(|f| !f.trim().is_empty()) {
                found.config.extras.folder = Some(folder.trim().to_owned());
            }
            // IDEA's "Allow multiple instances".
            found.config.allow_parallel = c.attr("singleton") == Some("false");
            found.ignored.sort();
            found
        });
        Entry { name, result }
    }

    fn convert(&self, name: &str, c: &El) -> Res<Found> {
        let ty = c.attr("type").unwrap_or_default();
        let factory = c.attr("factoryName").unwrap_or_default();
        let mut ignored = Vec::new();
        let mut members = Vec::new();
        let config = match ty {
            PYTHON => self.python(name, c, &mut ignored)?,
            DJANGO_SERVER => self.django_server(name, c, &mut ignored)?,
            DJANGO_TESTS => self.django_tests(name, c, &mut ignored)?,
            PYTHON_TESTS if matches!(factory, "py.test" | "pytest") => self.pytest(name, c, &mut ignored)?,
            PYTHON_TESTS if factory == "Unittests" => self.unittest(name, c, &mut ignored)?,
            PYTHON_TESTS if factory == "Doctests" => self.doctest(name, c, &mut ignored)?,
            NPM => self.npm(name, c, &mut ignored)?,
            JEST | VITEST => self.js_tests(name, c, ty == VITEST, &mut ignored)?,
            NODE => self.node(name, c, &mut ignored)?,
            SHELL => self.shell(name, c)?,
            APPLICATION => self.java_app(name, c, false, &mut ignored)?,
            JAR_APPLICATION => self.jar_app(name, c, &mut ignored)?,
            SPRING_BOOT => self.java_app(name, c, true, &mut ignored)?,
            JUNIT => self.junit(name, c, &mut ignored)?,
            MAVEN => self.maven(name, c, &mut ignored)?,
            GRADLE => self.gradle(name, c, &mut ignored)?,
            GO_APPLICATION => self.go_config(name, c, false, &mut ignored)?,
            GO_TEST => self.go_config(name, c, true, &mut ignored)?,
            FLUTTER => self.flutter(name, c)?,
            DOCKER => self.docker(name, c, &mut ignored)?,
            COMPOUND => {
                members = c.children_named("toRun").filter_map(|t| t.attr("name")).map(str::to_owned).collect();
                config(name, "compound", String::new(), Vec::new(), None)
            }
            PYTHON_TESTS => return Err(SkipReason::UnsupportedType { type_: format!("{ty} ({factory})") }),
            other => return Err(SkipReason::UnsupportedType { type_: other.to_owned() }),
        };
        let origin = Origin { project_dir: self.project_dir.to_path_buf(), type_: ty.to_owned() };
        Ok(Found { config, members, ignored, origin, run_steps: Vec::new() })
    }

    /// The enabled steps of `<method>`, in order. A step without an equivalent is left out.
    fn before_launch(&self, method: &El, found: &mut Found) {
        // These build their module on every launch, after the steps: `build_policy` says how.
        let builds_itself = matches!(found.config.kind.as_str(), "application" | "spring-boot");
        // Version 2 lists every step; older files leave out the ones the IDE adds by default.
        let mut policy = (method.attr("v") == Some("2")).then_some(BuildPolicy::NoBuild);
        let mut own_build = None;
        for step in method.children_named("option") {
            let id = step.attr("name").unwrap_or_default();
            let enabled = step.attr("enabled") != Some("false");
            if builds_itself && matches!(id, "Make" | "MakeNoErrorCheck") {
                if enabled {
                    own_build = Some(found.config.extras.before_launch.len());
                    policy = (id == "MakeNoErrorCheck").then_some(BuildPolicy::MakeAndContinueOnErrors);
                } else if own_build.is_none() && id == "Make" {
                    policy = Some(BuildPolicy::NoBuild);
                }
                continue;
            }
            if !enabled {
                continue;
            }
            let machine_values = self.machine_values.get();
            let Some(task) = self.before_launch_task(id, step, &found.config) else {
                self.machine_values.set(machine_values);
                found.ignored.push(format!("before launch ({id})"));
                continue;
            };
            if task.kind == "run" {
                found.run_steps.push(Origin {
                    project_dir: self.project_dir.to_path_buf(),
                    type_: step.attr("run_configuration_type").unwrap_or_default().to_owned(),
                });
            }
            found.config.extras.before_launch.push(task);
        }
        if !builds_itself {
            return;
        }
        // Steps after the build may use the classes it compiles: build before them too.
        if let Some(at) = own_build.filter(|&at| at < found.config.extras.before_launch.len()) {
            if policy.is_none() {
                let build = BeforeLaunchTask { kind: "build".into(), ..Default::default() };
                found.config.extras.before_launch.insert(at, build);
            } else {
                // A build that fails would stop the launch, which this one must not.
                found.ignored.push("build before the other launch steps".into());
            }
        }
        found.config.extras.build_policy = policy;
    }

    /// The step `id` of a configuration converted to `rc`. The target of a `run` step is a name
    /// until [`super::finish`] gives the configurations ids.
    fn before_launch_task(&self, id: &str, step: &El, rc: &RunConfig) -> Option<BeforeLaunchTask> {
        // A path variable without a value leaves out the step, not the configuration.
        let path = |key: &str| Some(normalize(&self.project_dir.join(self.path(step.attr(key)).ok()??)));
        // Words are split before their variables get values: a folder's name may have spaces.
        let words = |key: &str, quotes: Quotes, dir: &Path| {
            let words = parse_params(step.attr(key).unwrap_or_default(), quotes).into_iter().map(|word| {
                let value = path_from(self.root, file_url_path(&self.expand(&word).ok()?), dir);
                // `-Dkey=$PROJECT_DIR$/file` keeps the folder of this machine.
                if word.contains('$') && value.contains(&*self.root.to_string_lossy()) {
                    self.machine_values.set(true);
                }
                Some(value)
            });
            words.collect::<Option<Vec<_>>>()
        };
        let build_tool = |kind: &str, args: Vec<String>, dir: &Path| {
            let dir = relative_to(dir, self.root).filter(|d| d != ".." && !d.starts_with("../"))?;
            Some(BeforeLaunchTask { kind: kind.into(), target: join_args(&args), project_dir: Some(dir) })
        };
        match id {
            "Make" | "MakeProject" => Some(BeforeLaunchTask { kind: "build".into(), ..Default::default() }),
            "RunConfigurationTask" => {
                let name = step.attr("run_configuration_name")?.trim().to_owned();
                Some(BeforeLaunchTask { kind: "run".into(), target: name, ..Default::default() })
            }
            "Maven.BeforeRunTask" => {
                let pom = path("file")?;
                let dir = pom.parent()?;
                let mut goals = words("goal", Quotes::Double, dir).filter(|goals| !goals.is_empty())?;
                let file = pom.file_name()?.to_string_lossy();
                if file != "pom.xml" {
                    goals.extend(["-f".to_owned(), file.into_owned()]);
                }
                build_tool("maven", goals, dir)
            }
            "Gradle.BeforeRunTask" => {
                // JVM options of the Gradle daemon have no place in a task line.
                if step.attr("vmOptions").is_some_and(|o| !o.trim().is_empty()) {
                    return None;
                }
                let dir = path("externalProjectPath")?;
                // A subproject's tasks run in the folder of its build, which paths are relative to.
                let build = self.gradle_build(&dir);
                let mut line = words("tasks", Quotes::Single, build).filter(|tasks| !tasks.is_empty())?;
                line.extend(words("scriptParameters", Quotes::Single, build)?);
                build_tool("gradle", line, &dir)
            }
            // The step has the fields of an npm configuration; a shell command runs where the
            // configuration does, with no variables of its own, in a shell with its own quoting.
            "NpmBeforeRunTask" => {
                // The folder a variable stands for may have spaces.
                if step.value("arguments").is_some_and(|a| a.contains('$')) {
                    return None;
                }
                let mut left_out = Vec::new();
                let npm = self.npm("", step, &mut left_out).ok()?;
                let plain = left_out.is_empty() && npm.env.is_empty() && npm.extras == crate::RunExtras::default();
                let line = [vec![npm.command], npm.args].concat();
                let unquoted = |a: &String| {
                    !a.is_empty() && a.chars().all(|c| c.is_ascii_alphanumeric() || "-_./:=@,+".contains(c))
                };
                (plain && npm.cwd == rc.cwd && line.iter().all(unquoted)).then(|| BeforeLaunchTask {
                    kind: "command".into(),
                    target: line.join(" "),
                    ..Default::default()
                })
            }
            _ => None,
        }
    }

    /// Words of a Docker CLI option or container command field: expands known JetBrains path
    /// macros while leaving other `$NAME$` untouched, and honors both single and double quotes.
    fn docker_words(&self, value: Option<&str>) -> Res<Vec<String>> {
        match value.map(str::trim) {
            Some(v) if !v.is_empty() => Ok(parse_params(&self.expand_with(v, Unknown::Keep)?, Quotes::Single)),
            _ => Ok(Vec::new()),
        }
    }

    /// Resolves a Docker file/folder path relative to `self.project_dir`, written relative to
    /// `self.root` (with `/` separators) when inside the opened folder, or absolute otherwise.
    fn docker_path(&self, raw: &str) -> String {
        let slash = raw.replace('\\', "/");
        if is_absolute_or_rooted(&slash) {
            let norm = normalize(Path::new(&slash));
            return path_from(self.root, norm.to_string_lossy().into_owned(), self.root).replace('\\', "/");
        }
        let abs = normalize(&self.project_dir.join(&slash));
        path_from(self.root, abs.to_string_lossy().into_owned(), self.root).replace('\\', "/")
    }

    /// Host side of a Docker volume binding: named volumes (`app-cache`) stay as written; host
    /// paths (`$PROJECT_DIR$/data/`, `./data`, `/etc/localtime`, `C:\data`) resolve to normalized
    /// paths without mangling Unix-rooted paths on Windows or Windows drive paths on Unix.
    fn docker_volume_host_path(&self, raw: &str) -> String {
        let trimmed = raw.trim();
        let is_path =
            trimmed.starts_with('.') || trimmed.contains('/') || trimmed.contains('\\') || has_windows_drive(trimmed);
        if !is_path {
            return trimmed.to_owned();
        }
        let slash = trimmed.replace('\\', "/");
        let joined = if is_absolute_or_rooted(&slash) { PathBuf::from(&slash) } else { self.project_dir.join(&slash) };
        normalize(&joined).to_string_lossy().replace('\\', "/")
    }

    /// `<option name="KEY"><list><DockerEnvVarImpl>…</DockerEnvVarImpl></list></option>`.
    fn docker_env_list(&self, settings: &El, key: &str) -> Res<Vec<(String, String)>> {
        let mut out = Vec::new();
        let Some(list) = settings.option_el(key).and_then(|o| o.child("list")) else {
            return Ok(out);
        };
        for item in list.children_named("DockerEnvVarImpl") {
            let Some(k) = item.option("name").map(str::trim).filter(|k| !k.is_empty()) else {
                continue;
            };
            let v = match item.option("value") {
                Some(raw) => self.expand_with(raw, Unknown::Keep)?,
                None => String::new(),
            };
            out.push((k.to_owned(), v));
        }
        Ok(out)
    }

    /// `<option name="KEY"><list><option value="…"/></list></option>`.
    fn docker_string_list(&self, settings: &El, key: &str) -> Res<Vec<String>> {
        let mut out = Vec::new();
        let Some(list) = settings.option_el(key).and_then(|o| o.child("list")) else {
            return Ok(out);
        };
        for item in list.children_named("option") {
            if let Some(v) = self.text(item.attr("value"))? {
                out.push(v);
            }
        }
        Ok(out)
    }

    /// Container run fields shared by JetBrains `dockerfile` and `docker-image` deployments.
    fn docker_container_options(&self, settings: &El, extra_run_args: Vec<String>, rc: &mut RunConfig) -> Res<()> {
        if let Some(container_name) = self.text(settings.option("containerName"))? {
            rc.extras.params.insert("containerName".into(), container_name);
        }
        let mut ports = Vec::new();
        if let Some(list) = settings.option_el("portBindings").and_then(|o| o.child("list")) {
            for item in list.children_named("DockerPortBindingImpl") {
                let Some(container_port) = self.text(item.option("containerPort"))? else {
                    continue;
                };
                let host_ip = self.text(item.option("hostIp"))?;
                let host_port = self.text(item.option("hostPort"))?;
                let proto = self.text(item.option("protocol"))?.filter(|p| !p.eq_ignore_ascii_case("tcp"));
                let mut spec = match (host_ip, host_port) {
                    (Some(ip), Some(hp)) => format!("{ip}:{hp}:{container_port}"),
                    (None, Some(hp)) => format!("{hp}:{container_port}"),
                    (Some(ip), None) => format!("{ip}::{container_port}"),
                    (None, None) => container_port,
                };
                if let Some(p) = proto {
                    spec.push('/');
                    spec.push_str(&p);
                }
                ports.push(spec);
            }
        }
        if !ports.is_empty() {
            rc.extras.params.insert("ports".into(), ports.join(", "));
        }

        let mut run_args = self.docker_words(settings.option("commandLineOptions"))?;
        let has_pull_flag = run_args.iter().any(|a| a == "--pull" || a.starts_with("--pull="));
        if has_pull_flag {
            // Explicit `--pull` in `commandLineOptions` wins over the `pullImage` dropdown.
            rc.extras.params.remove("pull");
        } else {
            run_args.extend(extra_run_args);
        }

        let mut volumes = Vec::new();
        if let Some(list) = settings.option_el("volumeBindings").and_then(|o| o.child("list")) {
            for item in list.children_named("DockerVolumeBindingImpl") {
                let Some(container_path) = self.text(item.option("containerPath"))? else {
                    continue;
                };
                let host_path = self.path(item.option("hostPath"))?.map(|p| self.docker_volume_host_path(&p));
                // Anonymous volumes (`-v /data`) have no host side, so `:ro` only applies to bind/named mounts.
                let spec = match host_path {
                    Some(hp) if item.flag("readOnly") => format!("{hp}:{container_path}:ro"),
                    Some(hp) => format!("{hp}:{container_path}"),
                    None => container_path,
                };
                if needs_flag_fallback(&spec) {
                    run_args.extend(["-v".to_owned(), spec]);
                } else {
                    volumes.push(spec);
                }
            }
        }
        if !volumes.is_empty() {
            rc.extras.params.insert("volumes".into(), volumes.join("; "));
        }

        let mut container_env = Vec::new();
        for (k, v) in self.docker_env_list(settings, "envVars")? {
            let entry = format!("{k}={v}");
            if needs_flag_fallback(&entry) {
                run_args.extend(["-e".to_owned(), entry]);
            } else {
                container_env.push(entry);
            }
        }
        if !container_env.is_empty() {
            rc.extras.params.insert("containerEnv".into(), container_env.join("; "));
        }

        if let Some(raw) = settings.option("entrypoint").map(str::trim).filter(|v| !v.is_empty()) {
            let entrypoint = self.expand_with(raw, Unknown::Keep)?;
            run_args.extend(["--entrypoint".to_owned(), entrypoint]);
        }
        if !run_args.is_empty() {
            rc.extras.params.insert("runOptions".into(), format_args(&run_args));
        }
        let command_args = self.docker_words(settings.option("command"))?;
        if !command_args.is_empty() {
            rc.extras.params.insert("command".into(), format_args(&command_args));
        }
        Ok(())
    }

    /// Keep Docker's form fields; the frontend resolves the server name to a saved connection
    /// and uses the native Docker run types to generate the platform's run and stop commands.
    fn docker(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let deployment = c.child("deployment").ok_or(SkipReason::NothingToRun)?;
        let settings = deployment.child("settings").ok_or(SkipReason::NothingToRun)?;
        let server_name = c.attr("server-name").unwrap_or_default().trim().to_owned();
        let rc = match deployment.attr("type").unwrap_or_default() {
            "dockerfile" => self.docker_dockerfile(name, settings, server_name, ignored)?,
            "docker-image" => self.docker_image(name, settings, server_name, ignored)?,
            "docker-compose.yml" => self.docker_compose(name, settings, server_name, ignored)?,
            other => return Err(SkipReason::UnsupportedType { type_: format!("{DOCKER} ({other})") }),
        };
        // The resolved connection ID belongs to this machine, not to the shared project.
        self.machine_values.set(true);
        Ok(rc)
    }

    fn docker_dockerfile(
        &self,
        name: &str,
        settings: &El,
        server_name: String,
        ignored: &mut Vec<String>,
    ) -> Res<RunConfig> {
        let file = self.path(settings.option("sourceFilePath"))?.ok_or(SkipReason::NothingToRun)?;
        let run_image = !settings.flag("buildOnly");
        let mut rc = config(name, "docker-dockerfile", String::new(), Vec::new(), None);
        rc.extras.params.extend([
            ("dockerfile".into(), self.docker_path(&file)),
            ("runImage".into(), run_image.to_string()),
            ("serverName".into(), server_name),
        ]);
        if let Some(context) = self.path(settings.option("contextFolderPath"))? {
            rc.extras.params.insert("context".into(), self.docker_path(&context));
        }
        if let Some(tag) = self.text(settings.option("imageTag"))? {
            rc.extras.params.insert("tag".into(), tag);
        }

        // Lift `--target <stage>` / `--target=<stage>` out of `buildCliOptions` into the Build stage field.
        let raw_build = self.docker_words(settings.option("buildCliOptions"))?;
        let mut build_opts = Vec::with_capacity(raw_build.len());
        let mut target: Option<String> = None;
        let mut it = raw_build.into_iter().peekable();
        while let Some(arg) = it.next() {
            if target.is_none()
                && let Some(stage) = arg.strip_prefix("--target=").filter(|s| !s.is_empty())
            {
                target = Some(stage.to_owned());
            } else if target.is_none() && arg == "--target" && it.peek().is_some_and(|n| !n.starts_with('-')) {
                target = it.next();
            } else {
                build_opts.push(arg);
            }
        }
        if let Some(stage) = target {
            rc.extras.params.insert("target".into(), stage);
        }

        let mut build_args = Vec::new();
        for (k, v) in self.docker_env_list(settings, "buildArgs")? {
            let entry = format!("{k}={v}");
            if needs_flag_fallback(&entry) {
                build_opts.extend(["--build-arg".to_owned(), entry]);
            } else {
                build_args.push(entry);
            }
        }
        if !build_args.is_empty() {
            rc.extras.params.insert("buildArgs".into(), build_args.join("; "));
        }
        if !build_opts.is_empty() {
            rc.extras.params.insert("buildOptions".into(), format_args(&build_opts));
        }

        self.docker_container_options(settings, Vec::new(), &mut rc)?;

        record_ignored_docker_options(
            settings,
            &[
                "sourceFilePath",
                "contextFolderPath",
                "imageTag",
                "buildOnly",
                "buildCliOptions",
                "buildArgs",
                "containerName",
                "portBindings",
                "volumeBindings",
                "envVars",
                "entrypoint",
                "commandLineOptions",
                "command",
                "showCommandPreview",
            ],
            ignored,
        );
        Ok(rc)
    }

    fn docker_image(
        &self,
        name: &str,
        settings: &El,
        server_name: String,
        ignored: &mut Vec<String>,
    ) -> Res<RunConfig> {
        let image = self.text(settings.option("imageTag"))?.ok_or(SkipReason::NothingToRun)?;
        let mut rc = config(name, "docker-image", String::new(), Vec::new(), None);
        rc.extras.params.extend([("image".into(), image), ("serverName".into(), server_name)]);
        let mut extra_run_args = Vec::new();
        match settings.option("pullImage").map(str::trim) {
            Some("ALWAYS" | "true") => {
                rc.extras.params.insert("pull".into(), "true".into());
            }
            Some("NEVER") => extra_run_args.extend(["--pull".to_owned(), "never".to_owned()]),
            None | Some("" | "MISSING" | "false") => {}
            Some(_) => ignored.push("pullImage".into()),
        }
        self.docker_container_options(settings, extra_run_args, &mut rc)?;
        record_ignored_docker_options(
            settings,
            &[
                "imageTag",
                "pullImage",
                "containerName",
                "portBindings",
                "volumeBindings",
                "envVars",
                "entrypoint",
                "commandLineOptions",
                "command",
                "showCommandPreview",
            ],
            ignored,
        );
        Ok(rc)
    }

    fn docker_compose(
        &self,
        name: &str,
        settings: &El,
        server_name: String,
        ignored: &mut Vec<String>,
    ) -> Res<RunConfig> {
        let primary = self.path(settings.option("sourceFilePath"))?.ok_or(SkipReason::NothingToRun)?;
        let mut files = vec![self.docker_path(&primary)];
        for extra in self.docker_string_list(settings, "secondarySourceFiles")? {
            let p = self.docker_path(&file_url_path(&extra));
            if !files.contains(&p) {
                files.push(p);
            }
        }
        let detach = settings.option("upDetach") != Some("false");
        let mut rc = config(name, "docker-compose", String::new(), Vec::new(), None);
        rc.extras.params.extend([
            ("files".into(), files.join("; ")),
            ("detach".into(), detach.to_string()),
            ("serverName".into(), server_name),
        ]);
        if let Some(project) = self.text(settings.option("composeProjectName"))? {
            rc.extras.params.insert("project".into(), project);
        }
        let services = self.docker_string_list(settings, "services")?;
        if !services.is_empty() {
            rc.extras.params.insert("services".into(), services.join(" "));
        }

        let mut cli_build = false;
        let mut cli_no_build = false;
        let mut up_opts = Vec::new();
        for tok in self.docker_words(settings.option("commandLineOptions"))? {
            if tok == "--build" {
                cli_build = true;
            } else {
                if tok == "--no-build" {
                    cli_no_build = true;
                }
                up_opts.push(tok);
            }
        }
        // `commandLineOptions` wins over XML checkboxes; never emit incompatible `--build` + `--no-build`.
        let build = cli_build || (!cli_no_build && (settings.flag("upForceBuild") || settings.flag("upBuild")));
        for (opt, flag) in [
            ("upForceRecreate", "--force-recreate"),
            ("upRemoveOrphans", "--remove-orphans"),
            ("upAlwaysRecreate", "--always-recreate-deps"),
            ("upRenewAnonVolumes", "--renew-anon-volumes"),
        ] {
            if settings.flag(opt) && !up_opts.iter().any(|t| t == flag) {
                up_opts.push(flag.to_owned());
            }
        }
        if settings.flag("upNoBuild") && !build && !cli_no_build {
            up_opts.push("--no-build".to_owned());
        }
        if let Some(timeout) = self.text(settings.option("upTimeout"))?
            && !up_opts.iter().any(|t| t == "--timeout" || t.starts_with("--timeout="))
        {
            up_opts.extend(["--timeout".to_owned(), timeout]);
        }
        if build {
            rc.extras.params.insert("build".into(), "true".into());
        }
        if !up_opts.is_empty() {
            rc.extras.params.insert("upOptions".into(), format_args(&up_opts));
        }

        for (k, v) in self.docker_env_list(settings, "envVars")? {
            rc.env.insert(k, v);
        }
        let mut env_files = Vec::new();
        if let Some(p) = self.path(settings.option("envFilePath"))? {
            env_files.push(self.docker_path(&p));
        }
        for raw in self.docker_string_list(settings, "envFilePaths")? {
            let p = self.docker_path(&file_url_path(&raw));
            if !env_files.contains(&p) {
                env_files.push(p);
            }
        }
        if !env_files.is_empty() {
            rc.extras.params.insert("envFiles".into(), env_files.join("; "));
        }

        record_ignored_docker_options(
            settings,
            &[
                "sourceFilePath",
                "secondarySourceFiles",
                "composeProjectName",
                "services",
                "upDetach",
                "upForceBuild",
                "upBuild",
                "commandLineOptions",
                "upForceRecreate",
                "upRemoveOrphans",
                "upAlwaysRecreate",
                "upNoBuild",
                "upRenewAnonVolumes",
                "upTimeout",
                "envVars",
                "envFilePath",
                "envFilePaths",
                "showCommandPreview",
            ],
            ignored,
        );
        Ok(rc)
    }

    /// A Go Application (`GoApplicationRunConfiguration`) or Go Test configuration. Both share
    /// the kind (package / file / directory), the target node, `go_parameters` (go tool
    /// arguments) and envs; a test adds a `pattern` and program arguments go after `-args`.
    fn go_config(&self, name: &str, c: &El, test: bool, _ignored: &mut Vec<String>) -> Res<RunConfig> {
        let (dir, cwd) = self.cwd(c.value("working_directory"))?;
        let scope = match c.value("kind").unwrap_or("PACKAGE") {
            "FILE" => "file",
            "DIRECTORY" => "directory",
            _ => "package",
        };
        let path_target = |value: Option<&str>| -> Res<Option<String>> {
            Ok(self.path(value)?.map(|p| path_from(self.root, p, &dir)).filter(|p| !p.is_empty()))
        };
        let target = match scope {
            "file" => path_target(c.value("filePath"))?
                .or(self.text(c.value("package"))?)
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| ".".to_owned()),
            "directory" => path_target(c.value("directory"))?.unwrap_or_else(|| ".".to_owned()),
            _ => self.text(c.value("package"))?.filter(|t| !t.is_empty()).unwrap_or_else(|| ".".to_owned()),
        };
        let raw_tool = self.text(c.value("go_parameters"))?.unwrap_or_default();
        let tool_args = parse_params(&raw_tool, Quotes::Double);
        let raw_program = self.text(c.value("parameters"))?.unwrap_or_default();
        let program_args = parse_params(&raw_program, Quotes::Double);
        let pattern = self.text(c.value("pattern"))?.unwrap_or_default();
        let output_dir =
            self.path(c.value("output_directory"))?.map(|p| path_from(self.root, p, self.root)).unwrap_or_default();
        // The form's module is the working directory relative to the project root.
        let module = cwd.as_ref().map(|d| d.to_string_lossy().replace('\\', "/")).unwrap_or_default();
        let run_after_build = c.option("run") != Some("false");
        let targets: Vec<String> = if scope == "file" {
            target.split('|').map(|t| t.trim().to_owned()).filter(|t| !t.is_empty()).collect()
        } else {
            vec![target.clone()]
        };
        let mut args = vec![if test { "test".to_owned() } else { "build".to_owned() }];
        args.extend(tool_args.clone());
        if test {
            if !pattern.is_empty() {
                args.extend(["-run".to_owned(), pattern.clone()]);
            }
            args.extend(targets);
            if !program_args.is_empty() {
                args.push("-args".to_owned());
                args.extend(program_args.clone());
            }
        } else {
            args.extend(targets);
        }
        let mut rc = config(name, "go", "go".into(), args, Some("delve"));
        rc.cwd = cwd.map(Into::into);
        rc.is_test = test;
        let mut params = BTreeMap::from([
            ("goKind".to_owned(), if test { "test" } else { "build" }.to_owned()),
            ("scope".to_owned(), scope.to_owned()),
            ("target".to_owned(), target),
            ("toolArgs".to_owned(), raw_tool),
            ("programArgs".to_owned(), raw_program),
            ("module".to_owned(), module),
        ]);
        if test {
            if !pattern.is_empty() {
                params.insert("pattern".to_owned(), pattern);
            }
        } else {
            params.insert("outputDir".to_owned(), output_dir);
            params.insert("runAfterBuild".to_owned(), run_after_build.to_string());
        }
        if !program_args.is_empty() {
            params.insert("programArgv".to_owned(), serde_json::to_string(&program_args).unwrap_or_default());
        }
        params.retain(|_, value| !value.is_empty());
        rc.extras.params = params;
        self.envs(c, &mut rc);
        Ok(rc)
    }

    /// The Flutter plugin's configuration (its `SdkFields`): `flutter run` in the entry's package,
    /// `--flavor=<buildFlavor>` then `additionalArgs` after the entry, in the order the Flutter
    /// form writes them. `attachArgs` (for Flutter Attach) is a form field: with it the form's
    /// params are stored.
    fn flutter(&self, name: &str, c: &El) -> Res<RunConfig> {
        let Some(entry) = self.path(c.option("filePath"))? else {
            return Err(SkipReason::NothingToRun);
        };
        let entry = normalize(&self.project_dir.join(entry));
        let Some((package, _)) = dart_package(self.root, &entry) else {
            return Err(SkipReason::MissingFile { file: "pubspec.yaml".into() });
        };
        let flavor = self.text(c.option("buildFlavor"))?;
        let mut extra: Vec<String> = flavor.iter().map(|f| format!("--flavor={f}")).collect();
        extra.extend(self.words(c.option("additionalArgs"))?);
        let mut rc = flutter_run(name, self.root, &package, &entry, extra);
        if let Some(attach) = self.text(c.option("attachArgs"))? {
            let params = [
                ("entry", rc.args.get(2).cloned()),
                ("flavor", flavor),
                ("arguments", self.text(c.option("additionalArgs"))?),
                ("attachArgs", Some(attach)),
            ];
            rc.extras.params = params.into_iter().filter_map(|(k, v)| Some((k.to_owned(), v?))).collect();
        }
        // `<option name="envs"><map><entry key=… value=…/></map></option>`.
        let envs = c.children_named("option").filter(|o| o.attr("name") == Some("envs"));
        for e in envs.flat_map(|o| o.children.iter()).flat_map(|m| m.children_named("entry")) {
            if let Some(key) = e.attr("key").filter(|k| !k.is_empty()) {
                rc.env.insert(key.to_owned(), e.attr("value").unwrap_or_default().to_owned());
            }
        }
        Ok(rc)
    }

    // ------------------------------------------------------------- Python

    /// The interpreter (`SDK_HOME` when the configuration doesn't use the module's), its
    /// options, and the working directory.
    fn interpreter(&self, c: &El, ignored: &mut Vec<String>) -> Res<(String, Vec<String>, PathBuf, Option<PathBuf>)> {
        let (dir, cwd) = self.cwd(c.option("WORKING_DIRECTORY"))?;
        let sdk = if c.flag("IS_MODULE_SDK") { None } else { self.path(c.option("SDK_HOME"))? };
        let (exe, mut args) = match sdk {
            Some(sdk) => (path_from(self.root, sdk, &dir), Vec::new()),
            None => project_python(self.root, &dir),
        };
        args.extend(self.words(c.option("INTERPRETER_OPTIONS"))?);
        // A flag (`AbstractPythonRunConfiguration.java:320-321`): `false` leaves nothing out.
        if c.option("RUN_TOOL") == Some("true") {
            ignored.push("RUN_TOOL".into());
        }
        Ok((exe, args, dir, cwd))
    }

    /// `envs`, `PARENT_ENVS`, `ENV_FILES` and the EnvFile plugin's files.
    fn python_env(&self, c: &El, rc: &mut RunConfig, ignored: &mut Vec<String>) -> Res<()> {
        self.envs(c, rc);
        rc.extras.include_system_env = c.option("PARENT_ENVS") != Some("false");
        // PyCharm 2024+: "Paths to .env files", joined with `File.pathSeparator`.
        for file in split_env_files(c.option("ENV_FILES").unwrap_or_default(), PATH_SEPARATOR) {
            if let Some(file) = self.path(Some(file))? {
                rc.extras.env_files.push(path_from(self.root, file, self.root));
            }
        }
        self.envfile_plugin(c, rc, ignored)
    }

    /// Environment variables, as written: IDEA doesn't put path macros there
    /// (`RunConfigurationPathMacroFilter`), and the Python and Shell types pass `$NAME$` through as is.
    fn envs(&self, c: &El, rc: &mut RunConfig) {
        for env in c.child("envs").into_iter().flat_map(|e| e.children_named("env")) {
            if let Some(key) = env.attr("name").filter(|k| !k.is_empty()) {
                rc.env.insert(key.to_owned(), env.attr("value").unwrap_or_default().to_owned());
            }
        }
    }

    /// The EnvFile plugin (`net.ashald.envfile`): its enabled `.env` entries.
    fn envfile_plugin(&self, c: &El, rc: &mut RunConfig, ignored: &mut Vec<String>) -> Res<()> {
        let Some(ext) = c.children_named("extension").find(|e| e.attr("name") == Some("net.ashald.envfile")) else {
            return Ok(());
        };
        if !ext.flag("IS_ENABLED") {
            return Ok(());
        }
        for entry in ext.child("ENTRIES").into_iter().flat_map(|e| e.children_named("ENTRY")) {
            let path = entry.attr("PATH").unwrap_or_default();
            if entry.attr("IS_ENABLED") == Some("false") || path.is_empty() {
                continue;
            }
            if entry.attr("PARSER").is_some_and(|p| p != "env") || entry.attr("IS_EXECUTABLE") == Some("true") {
                ignored.push(format!("EnvFile {path}"));
                continue;
            }
            if let Some(file) = self.path(Some(path))? {
                rc.extras.env_files.push(path_from(self.root, file, self.root));
            }
        }
        Ok(())
    }

    fn python(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let (exe, mut args, dir, cwd) = self.interpreter(c, ignored)?;
        let Some(script) = self.text(c.option("SCRIPT_NAME"))? else {
            return Err(SkipReason::NothingToRun);
        };
        if c.flag("MODULE_MODE") {
            args.extend(["-m".to_owned(), script]);
        } else {
            args.push(path_from(self.root, file_url_path(&script), &dir));
        }
        args.extend(self.args(c.option("PARAMETERS"), &dir)?);
        let mut rc = config(name, "python", exe, args, Some("debugpy"));
        rc.cwd = cwd.map(Into::into);
        rc.extras.emulate_terminal = c.flag("EMULATE_TERMINAL");
        if c.flag("REDIRECT_INPUT") {
            ignored.push("REDIRECT_INPUT".into());
        }
        self.python_env(c, &mut rc, ignored)?;
        Ok(rc)
    }

    /// `manage.py` relative to the working directory: there, at the root, or one level down.
    fn manage_py(&self, dir: &Path) -> Res<String> {
        let mut candidates = vec![dir.join("manage.py"), self.project_dir.join("manage.py")];
        if let Ok(read) = std::fs::read_dir(self.project_dir) {
            let mut nested: Vec<PathBuf> =
                read.flatten().map(|e| e.path().join("manage.py")).filter(|p| p.is_file()).collect();
            if nested.len() == 1 {
                candidates.append(&mut nested);
            }
        }
        let found =
            candidates.into_iter().find(|p| p.is_file()).ok_or(SkipReason::MissingFile { file: "manage.py".into() })?;
        Ok(relative_to(&normalize(&found), dir).unwrap_or_else(|| found.to_string_lossy().into_owned()))
    }

    fn django_server(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let (exe, mut args, dir, cwd) = self.interpreter(c, ignored)?;
        let manage = self.manage_py(&dir)?;
        let custom = if c.flag("useCustomRunCommand") { self.text(c.option("customRunCommand"))? } else { None };
        // The Django server form runs `manage.py runserver` from the working directory; another
        // script or command stays a Python run.
        let kind = if custom.is_none() && manage == "manage.py" { "django" } else { "python" };
        args.push(manage);
        args.push(custom.unwrap_or_else(|| "runserver".into()));
        let port = self.text(c.option("port"))?;
        match (self.text(c.option("host"))?, port) {
            (Some(host), port) => args.push(format!("{host}:{}", port.as_deref().unwrap_or("8000"))),
            (None, Some(port)) => args.push(port),
            (None, None) => {}
        }
        if c.flag("runNoReload") {
            args.push("--noreload".into());
        }
        args.extend(self.words(c.option("additionalOptions"))?);
        for key in ["browserUrl", "launchJavascriptDebuger", "runTestServer"] {
            if c.option(key).is_some_and(|v| !v.is_empty() && v != "false") {
                ignored.push(key.into());
            }
        }
        let mut rc = config(name, kind, exe, args, Some("debugpy"));
        rc.cwd = cwd.map(Into::into);
        self.python_env(c, &mut rc, ignored)?;
        Ok(rc)
    }

    fn django_tests(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let (exe, mut args, dir, cwd) = self.interpreter(c, ignored)?;
        let manage = self.manage_py(&dir)?;
        // The Django tests form runs `manage.py` from the working directory; another place stays a Python run.
        let kind = if manage == "manage.py" { "django-test" } else { "python" };
        args.extend([manage, "test".to_owned()]);
        args.extend(self.words(c.option("TARGET"))?);
        if c.flag("CUSTOM_SETTINGS")
            && let Some(settings) = self.path(c.option("SETTINGS_FILE"))?
        {
            args.extend(["--settings".to_owned(), settings_module(&settings, self.root, &dir)]);
        }
        if c.flag("USE_OPTIONS") {
            args.extend(self.words(c.option("OPTIONS"))?);
        }
        let mut rc = config(name, kind, exe, args, Some("debugpy"));
        rc.cwd = cwd.map(Into::into);
        // A test configuration either way: the test tree reads `manage.py test` output in a Python run too.
        rc.is_test = true;
        self.python_env(c, &mut rc, ignored)?;
        Ok(rc)
    }

    fn pytest(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let (exe, mut args, dir, cwd) = self.interpreter(c, ignored)?;
        args.extend(["-m".to_owned(), "pytest".to_owned()]);
        let field = |key: &str| c.option(key).map(json_string).filter(|v| !v.trim().is_empty());
        // As `PyTestConfiguration` (intellij-community `PyTest.kt:151-153`, `:181-183`): parameters only
        // follow a Python target (`name[params]`), keywords go to `-k` unless the target is custom.
        let target_type = field("_new_targetType");
        if let Some(target) = field("_new_target") {
            let target = self.expand(&target)?;
            match target_type.as_deref() {
                Some("PYTHON") => {
                    let params = field("_new_parameters").map(|p| format!("[{p}]")).unwrap_or_default();
                    match self.python_target(&target, &dir) {
                        Some(node_id) => args.push(format!("{node_id}{params}")),
                        // Not a module of the project (an installed package): pytest finds it by name.
                        None => {
                            args.extend(["--pyargs".to_owned(), target]);
                            if !params.is_empty() {
                                ignored.push("_new_parameters".into());
                            }
                        }
                    }
                }
                Some("CUSTOM") => {}
                _ => args.push(path_from(self.root, file_url_path(&target), &dir)),
            }
        }
        if target_type.as_deref() != Some("CUSTOM")
            && let Some(keywords) =
                field("_new_keywords").map(|k| strip_quotes(&k).to_owned()).filter(|k| !k.is_empty())
        {
            args.extend(["-k".to_owned(), keywords]);
        }
        // Single quotes group words here too (`PyTestsShared.kt:671`).
        args.extend(self.args_quoted(field("_new_additionalArguments").as_deref(), Quotes::Single, &dir)?);
        let mut rc = config(name, "pytest", exe, args, Some("debugpy"));
        rc.cwd = cwd.map(Into::into);
        rc.is_test = true;
        self.python_env(c, &mut rc, ignored)?;
        Ok(rc)
    }

    /// PyCharm's Unittests: a Python target (`tests.test_money.TestRound`) as unittest's name, a
    /// file as its path, a folder discovered (`discover -s`, with the configuration's pattern).
    fn unittest(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let (exe, mut args, dir, cwd) = self.interpreter(c, ignored)?;
        args.extend(["-m".to_owned(), "unittest".to_owned()]);
        let field = |key: &str| c.option(key).map(json_string).filter(|v| !v.trim().is_empty());
        if let Some(target) = field("_new_target") {
            let target = self.expand(&target)?;
            match field("_new_targetType").as_deref() {
                Some("PYTHON") => args.push(target),
                Some("CUSTOM") => {}
                _ => {
                    let path = path_from(self.root, file_url_path(&target), &dir);
                    if path.ends_with(".py") {
                        args.push(path);
                    } else {
                        args.extend(["discover".to_owned(), "-s".to_owned(), path]);
                        if let Some(pattern) = field("_new_pattern") {
                            args.extend(["-p".to_owned(), strip_quotes(&pattern).to_owned()]);
                        }
                    }
                }
            }
        }
        args.extend(self.args_quoted(field("_new_additionalArguments").as_deref(), Quotes::Single, &dir)?);
        let mut rc = config(name, "unittest", exe, args, Some("debugpy"));
        rc.cwd = cwd.map(Into::into);
        rc.is_test = true;
        self.python_env(c, &mut rc, ignored)?;
        Ok(rc)
    }

    /// PyCharm's Doctests: a file, or a Python target (`shop.money.round_eur`) as the IDE's
    /// `file::qualname` (the module found on disk like pytest's targets).
    fn doctest(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let (exe, mut args, dir, cwd) = self.interpreter(c, ignored)?;
        args.extend(["-m".to_owned(), "doctest".to_owned()]);
        let field = |key: &str| c.option(key).map(json_string).filter(|v| !v.trim().is_empty());
        args.extend(self.args_quoted(field("_new_additionalArguments").as_deref(), Quotes::Single, &dir)?);
        if let Some(target) = field("_new_target") {
            let target = self.expand(&target)?;
            match field("_new_targetType").as_deref() {
                Some("PYTHON") => match self.python_target(&target, &dir) {
                    Some(node) => args.push(match node.split_once("::") {
                        Some((file, rest)) => format!("{file}::{}", rest.replace("::", ".")),
                        None => node,
                    }),
                    None => ignored.push("_new_target".into()),
                },
                Some("CUSTOM") => {}
                _ => args.push(path_from(self.root, file_url_path(&target), &dir)),
            }
        }
        let mut rc = config(name, "doctest", exe, args, Some("debugpy"));
        rc.cwd = cwd.map(Into::into);
        rc.is_test = true;
        self.python_env(c, &mut rc, ignored)?;
        Ok(rc)
    }

    /// A pytest Python target (`tests.test_money.TestRound.test_eur`) as the node id PyCharm
    /// passes (`tests/test_money.py::TestRound::test_eur`, intellij-community `PyTestsShared.kt:366-400`):
    /// the longest prefix that is a module on disk (`a/b.py` or `a/b/__init__.py`, from the working
    /// directory, then the project root), then the rest as `::` symbols. Relative to `dir`.
    fn python_target(&self, dotted: &str, dir: &Path) -> Option<String> {
        let parts: Vec<&str> = dotted.split('.').collect();
        if parts.iter().any(|p| p.is_empty()) {
            return None;
        }
        for base in [dir, self.root] {
            for n in (1..=parts.len()).rev() {
                let module = parts[..n].join("/");
                let (file, node) = if base.join(format!("{module}.py")).is_file() {
                    (base.join(format!("{module}.py")), format!("{module}.py"))
                } else if base.join(&module).join("__init__.py").is_file() {
                    (base.join(&module), module.clone())
                } else {
                    continue;
                };
                let path = if base == dir { node } else { path_from(self.root, file.to_string_lossy().into(), dir) };
                return Some(
                    std::iter::once(path)
                        .chain(parts[n..].iter().map(|s| (*s).to_owned()))
                        .collect::<Vec<_>>()
                        .join("::"),
                );
            }
        }
        None
    }

    // ------------------------------------------------------------- JavaScript

    /// The configuration's own Node interpreter; `None` for the project's (`project`).
    fn node_interpreter(&self, c: &El) -> Res<Option<String>> {
        match c.value("node-interpreter").or_else(|| c.attr("node-interpreter")).map(str::trim) {
            None | Some("" | "project") => Ok(None),
            interpreter => self.path(interpreter),
        }
    }

    /// Kinds without an interpreter field keep the project's and list the setting as ignored.
    fn node_interpreter_ignored(&self, c: &El, ignored: &mut Vec<String>) -> Res<()> {
        if self.node_interpreter(c)?.is_some() {
            ignored.push("node-interpreter".into());
        }
        Ok(())
    }

    fn npm(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let package_json = self.path(c.value("package-json"))?;
        let dir = match &package_json {
            Some(p) => normalize(&self.project_dir.join(p))
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or(self.project_dir.to_path_buf()),
            None => self.project_dir.to_path_buf(),
        };
        let manager = match self.path(c.value("package-manager"))? {
            Some(pm) if ["npm", "pnpm", "yarn", "bun"].contains(&command_name(&pm)) => command_name(&pm).to_owned(),
            _ => ide_core::project_roots::package_manager(&dir).to_owned(),
        };
        let command = self.text(c.value("command"))?.unwrap_or_else(|| "run".into());
        let scripts: Vec<&str> = c
            .child("scripts")
            .into_iter()
            .flat_map(|s| s.children_named("script"))
            .filter_map(|s| s.attr("value"))
            .collect();
        let mut args = vec![command.clone()];
        let mut test = command == "test";
        if command == "run" {
            let Some(script) = scripts.first() else { return Err(SkipReason::NothingToRun) };
            test = crate::detect::is_test_script(script);
            args.push((*script).to_owned());
            if scripts.len() > 1 {
                ignored.push("scripts".into());
            }
        }
        let arguments = self.words(c.value("arguments"))?;
        args.extend(arguments.iter().cloned());
        let interpreter = self.node_interpreter(c)?;
        let package_dir = working_dir(self.root, &dir.to_string_lossy()).1;
        let mut rc = config(name, "npm", manager.clone(), args, Some("js-debug"));
        if let Some(interpreter) = interpreter {
            // The npm form's fields, so the interpreter shows there (and the rest still match).
            let script = if command == "run" { scripts.first().map(|s| (*s).to_owned()) } else { None };
            let mut params = BTreeMap::from([
                ("packageManager".to_owned(), manager),
                ("command".to_owned(), command),
                ("script".to_owned(), script.unwrap_or_default()),
                ("arguments".to_owned(), format_args(&arguments)),
                (
                    "packageDir".to_owned(),
                    package_dir.as_ref().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default(),
                ),
                ("nodeInterpreter".to_owned(), interpreter),
            ]);
            params.retain(|_, v| !v.is_empty());
            rc.extras.params = params;
        }
        rc.cwd = package_dir.map(Into::into);
        rc.is_test = test;
        self.envs(c, &mut rc);
        Ok(rc)
    }

    fn js_tests(&self, name: &str, c: &El, vitest: bool, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let (dir, cwd) = self.cwd(c.value("working-dir"))?;
        let mut args: Vec<String> = if vitest { vec!["vitest".into(), "run".into()] } else { vec!["jest".into()] };
        if !vitest && let Some(config_file) = self.path(c.value("config-file"))? {
            args.extend(["--config".to_owned(), path_from(self.root, config_file, &dir)]);
        }
        args.extend(self.args(c.value(if vitest { "vitest-options" } else { "jest-options" }), &dir)?);
        match c.value("scope-kind").unwrap_or("ALL") {
            "DIRECTORY" => args.extend(self.path(c.value("test-directory"))?.map(|d| path_from(self.root, d, &dir))),
            "TEST_FILE" | "SUITE" | "TEST" => {
                args.extend(self.path(c.value("test-file"))?.map(|f| path_from(self.root, f, &dir)));
                let names: Vec<&str> = c
                    .child("test-names")
                    .into_iter()
                    .flat_map(|n| n.children_named("test-name"))
                    .filter_map(|n| n.attr("value"))
                    .collect();
                if !names.is_empty() {
                    // Vitest 5 joins the names by " > ", Jest and earlier versions by a space.
                    let separator = if vitest { " (?:> )?" } else { " " };
                    let pattern = names.iter().map(|n| regex_escape(n)).collect::<Vec<_>>().join(separator);
                    let anchored = if c.value("scope-kind") == Some("TEST") {
                        format!("^{pattern}$")
                    } else {
                        format!("^{pattern}")
                    };
                    args.extend(["-t".to_owned(), anchored]);
                }
            }
            _ => {}
        }
        self.node_interpreter_ignored(c, ignored)?;
        let mut rc = config(name, "node", "npx".into(), args, Some("js-debug"));
        rc.cwd = cwd.map(Into::into);
        rc.is_test = true;
        self.envs(c, &mut rc);
        Ok(rc)
    }

    fn node(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let (dir, cwd) = self.cwd(c.attr("working-dir"))?;
        let Some(file) = self.path(c.attr("path-to-js-file"))? else {
            return Err(SkipReason::NothingToRun);
        };
        let mut args = self.words(c.attr("node-parameters"))?;
        args.push(path_from(self.root, file, &dir));
        args.extend(self.args(c.attr("application-parameters"), &dir)?);
        self.node_interpreter_ignored(c, ignored)?;
        let mut rc = config(name, "node", "node".into(), args, Some("js-debug"));
        rc.cwd = cwd.map(Into::into);
        self.envs(c, &mut rc);
        rc.extras.include_system_env = c.attr("pass-parent-envs") != Some("false");
        Ok(rc)
    }

    // ------------------------------------------------------------- Java

    fn jar_app(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let Some(jar) = self.path(c.option("JAR_PATH"))? else { return Err(SkipReason::NothingToRun) };
        let (dir, cwd) = self.cwd(c.option("WORKING_DIRECTORY"))?;
        let jar = path_from(self.root, jar, &dir);
        let vm = self.words(c.option("VM_PARAMETERS"))?;
        let program = self.words(c.option("PROGRAM_PARAMETERS"))?;
        let mut params = BTreeMap::from([
            ("jarPath".to_owned(), jar.clone()),
            ("vmOptions".to_owned(), format_args(&vm)),
            ("programArgs".to_owned(), format_args(&program)),
        ]);
        let mut command = "java".to_owned();
        if c.flag("ALTERNATIVE_JRE_PATH_ENABLED")
            && let Some(jre) = self.path(c.option("ALTERNATIVE_JRE_PATH"))?
        {
            // IDEA also stores SDK names here; those don't identify a JRE on this machine.
            if jre.contains('/') || jre.contains('\\') {
                let jre = jre.replace('\\', "/");
                command = if jre.ends_with("/bin/java") || jre.to_ascii_lowercase().ends_with("/bin/java.exe") {
                    jre.clone()
                } else {
                    format!("{}/bin/{}", jre.trim_end_matches('/'), if cfg!(windows) { "java.exe" } else { "java" })
                };
                params.insert("jre".to_owned(), jre);
            } else {
                ignored.push(format!("JRE {jre}"));
            }
        }
        let mut args = vm;
        args.extend(["-jar".to_owned(), jar]);
        args.extend(program);
        let mut rc = config(name, "jar-application", command, args, Some("java-debug"));
        rc.cwd = cwd.map(Into::into);
        rc.extras.params = params;
        rc.extras.include_system_env = c.option("PASS_PARENT_ENVS") != Some("false");
        self.envs(c, &mut rc);
        Ok(rc)
    }

    /// IDEA's Application and Spring Boot types, as the `application` / `spring-boot` forms run
    /// them: `java <vm options> -cp ${classpath} <main> [--spring.profiles.active=…] <arguments>`
    /// with the module's runtime classpath. The form's params are stored too: the dialog edits
    /// stored params as the form's values, so a partial map (the shortening alone) would hide the
    /// main class.
    fn java_app(&self, name: &str, c: &El, spring: bool, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let main_option = if spring { "SPRING_BOOT_MAIN_CLASS" } else { "MAIN_CLASS_NAME" };
        let Some(main) = self.text(c.option(main_option))? else { return Err(SkipReason::NothingToRun) };
        let (_, cwd) = self.cwd(c.option("WORKING_DIRECTORY"))?;
        let vm = self.words(c.option("VM_PARAMETERS"))?;
        let mut args = vm.clone();
        args.extend(["-cp".to_owned(), "${classpath}".to_owned(), main.clone()]);
        let profiles = if spring { self.text(c.option("ACTIVE_PROFILES"))? } else { None };
        if let Some(profiles) = &profiles {
            args.push(format!("--spring.profiles.active={profiles}"));
        }
        let program = self.words(c.option("PROGRAM_PARAMETERS"))?;
        args.extend(program.iter().cloned());
        let mut rc =
            config(name, if spring { "spring-boot" } else { "application" }, "java".into(), args, Some("java-debug"));
        rc.cwd = cwd.map(Into::into);
        let mut params =
            BTreeMap::from([("mainClass".to_owned(), main), ("classpath".to_owned(), "${classpath}".to_owned())]);
        if !vm.is_empty() {
            params.insert("vmOptions".to_owned(), format_args(&vm));
        }
        if !program.is_empty() {
            params.insert("programArgs".to_owned(), format_args(&program));
        }
        if let Some(profiles) = profiles {
            params.insert("activeProfiles".to_owned(), profiles);
        }
        if spring {
            // The form's update policy defaults (`updatePolicyDefaults`).
            params.insert("onUpdate".to_owned(), "ask".to_owned());
            params.insert("onDeactivation".to_owned(), "none".to_owned());
        }
        self.envs(c, &mut rc);
        if let Some(module) = c.child("module").and_then(|m| m.attr("name")).filter(|m| !m.is_empty()) {
            match module_dir(self.project_dir, module) {
                Some(dir) => {
                    let dir = self.in_root(&dir);
                    // The project root is `.` in the form (`ROOT_MODULE`).
                    params.insert("module".to_owned(), if dir.is_empty() { ".".to_owned() } else { dir.clone() });
                    rc.extras.module = Some(dir);
                }
                None => ignored.push(format!("module {module}")),
            }
        }
        // IDEA's "Shorten command line"; older versions write it as `<shortenClasspath name=…/>`.
        let shorten =
            c.option("SHORTEN_COMMAND_LINE").or_else(|| c.child("shortenClasspath").and_then(|e| e.attr("name")));
        match shorten {
            Some("ARGS_FILE") => {
                params.insert("shortenCommandLine".into(), "argfile".into());
            }
            Some("MANIFEST") => {
                params.insert("shortenCommandLine".into(), "jarmanifest".into());
            }
            Some("NONE") => {
                params.insert("shortenCommandLine".into(), "none".into());
            }
            // IDEA's own classpath-file launcher: the run shortens automatically instead.
            Some("CLASSPATH_FILE") => ignored.push("shorten command line (classpath file)".into()),
            _ => {}
        }
        rc.extras.params = params;
        // Options the forms have no field for.
        if c.flag("ALTERNATIVE_JRE_PATH_ENABLED") {
            ignored.push("JRE".into());
        }
        if c.flag("INCLUDE_PROVIDED_SCOPE") {
            ignored.push("provided scope".into());
        }
        if c.child("classpathModifications").is_some_and(|m| !m.children.is_empty()) {
            ignored.push("classpath modifications".into());
        }
        if spring {
            for (option, label) in [("HIDE_BANNER", "hide banner"), ("DEBUG_MODE", "debug output")] {
                if c.flag(option) {
                    ignored.push(label.into());
                }
            }
            if c.child("additionalParameters").is_some_and(|p| !p.children.is_empty()) {
                ignored.push("override configuration properties".into());
            }
        }
        Ok(rc)
    }

    // ------------------------------------------------------------- JUnit

    /// IDEA's JUnit configuration: a class, a method, a package or a pattern, run through the
    /// module's Maven or Gradle build (the `junit` kind, whose command line the UI derives from
    /// `module` and the test selector). VM options, environment variables and the module are
    /// kept; IDEA's `shortenClasspath` and before-launch steps belong to the build here.
    fn junit(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let object = c.option("TEST_OBJECT").unwrap_or("class");
        let class = self.text(c.option("MAIN_CLASS_NAME"))?.filter(|v| !v.is_empty());
        let method = self.text(c.option("METHOD_NAME"))?.filter(|v| !v.is_empty());
        let package = self.text(c.option("PACKAGE_NAME"))?.filter(|v| !v.is_empty());
        let mut params = BTreeMap::new();
        match object {
            "class" | "method" => {
                let Some(class) = class else { return Err(SkipReason::NothingToRun) };
                params.insert("className".to_owned(), class);
                match (object, method) {
                    ("method", Some(method)) => {
                        params.insert("testKind".to_owned(), "method".to_owned());
                        params.insert("methodName".to_owned(), method);
                    }
                    _ => {
                        params.insert("testKind".to_owned(), "class".to_owned());
                    }
                }
            }
            "package" => {
                let Some(package) = package else { return Err(SkipReason::NothingToRun) };
                params.insert("testKind".to_owned(), "package".to_owned());
                params.insert("packageName".to_owned(), package);
            }
            "pattern" => {
                // `<patterns><pattern testClass="a.OrderTest"/><pattern testClass="a.OrderTest,ships"/></patterns>`
                let mut patterns = Vec::new();
                for pattern in c.child("patterns").into_iter().flat_map(|p| p.children_named("pattern")) {
                    let Some(test) = self.text(pattern.attr("testClass"))? else { continue };
                    match test.split_once(',') {
                        // The builds name the methods of a pattern in their own ways.
                        Some(_) => ignored.push(format!("pattern {test}")),
                        None => patterns.push(test),
                    }
                }
                if patterns.is_empty() {
                    return Err(SkipReason::NothingToRun);
                }
                params.insert("testKind".to_owned(), "pattern".to_owned());
                params.insert("pattern".to_owned(), patterns.join(","));
            }
            other => return Err(SkipReason::UnsupportedType { type_: format!("JUnit ({other})") }),
        }
        let module = match c.child("module").and_then(|m| m.attr("name")).filter(|m| !m.is_empty()) {
            Some(module) => match module_dir(self.project_dir, module) {
                Some(dir) => self.in_root(&dir),
                None => {
                    ignored.push(format!("module {module}"));
                    String::new()
                }
            },
            None => String::new(),
        };
        // The project root is `.` in the form (`ROOT_MODULE`).
        params.insert("module".to_owned(), if module.is_empty() { ".".to_owned() } else { module });
        let vm = self.words(c.option("VM_PARAMETERS"))?;
        if !vm.is_empty() {
            params.insert("vmOptions".to_owned(), format_args(&vm));
        }
        let mut rc = config(name, "junit", String::new(), Vec::new(), Some("java-debug"));
        rc.is_test = true;
        rc.extras.params = params;
        self.envs(c, &mut rc);
        if let Some(dir) = self.path(c.option("WORKING_DIRECTORY"))?
            && normalize(&self.project_dir.join(dir)) != normalize(self.project_dir)
        {
            ignored.push("working directory".into());
        }
        Ok(rc)
    }

    // ------------------------------------------------------------- Maven

    /// Goals, then the options IDEA adds for them (`MavenExternalParameters`), as one Maven command line.
    fn maven(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let settings = c.child("MavenSettings");
        let part = |option: &str, name: &str| settings?.option_el(option)?.child(name);
        let Some(params) = part("myRunnerParameters", "MavenRunnerParameters") else { return Err(SkipReason::Invalid) };
        let mut args = self.option_list(params, "goals")?;
        if args.is_empty() {
            return Err(SkipReason::NothingToRun);
        }
        // Older versions keep the path of `pom.xml` itself as the working directory.
        let dir = params.option("workingDirPath").map(|d| d.strip_suffix("/pom.xml").unwrap_or(d));
        let (dir, cwd) = self.cwd(dir)?;
        if let Some(pom) = self.text(params.option("pomFileName"))?.filter(|pom| pom != "pom.xml") {
            args.extend(["-f".to_owned(), pom]);
        }
        let modules = self.option_list(params, "projectsCmdOptionValues")?;
        if !modules.is_empty() {
            args.extend(["-pl".to_owned(), modules.join(",")]);
        }
        args.extend(self.words(params.option("cmdOptions"))?);

        let mut profiles = self.option_list(params, "profiles")?;
        for (profile, enabled) in self.option_map(params, "profilesMap")? {
            let profile = if enabled == "false" { format!("!{profile}") } else { profile };
            if !profiles.contains(&profile) {
                profiles.push(profile);
            }
        }
        if !profiles.is_empty() {
            args.extend(["-P".to_owned(), profiles.join(",")]);
        }

        let mut env = BTreeMap::new();
        if let Some(runner) = part("myRunnerSettings", "MavenRunnerSettings") {
            let properties = self.option_map(runner, "mavenProperties")?;
            if runner.flag("skipTests") && !properties.iter().any(|(k, _)| k == "skipTests") {
                args.push("-DskipTests=true".to_owned());
            }
            args.extend(properties.into_iter().map(|(k, v)| format!("-D{k}={v}")));
            env.extend(self.option_map(runner, "environmentProperties")?);
            // Of Maven's own JVM, not of the ones its plugins start.
            if let Some(vm) = self.text(runner.option("vmOptions"))? {
                env.entry("MAVEN_OPTS".to_owned())
                    .and_modify(|opts: &mut String| *opts = format!("{opts} {vm}"))
                    .or_insert(vm);
            }
            if runner.option("jreName").is_some_and(|jre| !jre.is_empty() && jre != "#USE_PROJECT_JDK") {
                ignored.push("JRE".into());
            }
        }
        if let Some(general) = part("myGeneralSettings", "MavenGeneralSettings") {
            for (option, flag) in [
                ("workOffline", "--offline"),
                ("nonRecursive", "--non-recursive"),
                ("printErrorStackTraces", "--errors"),
                ("alwaysUpdateSnapshots", "--update-snapshots"),
            ] {
                if general.flag(option) {
                    args.push(flag.to_owned());
                }
            }
            let level = match general.option("outputLevel") {
                Some("DEBUG") => Some("--debug"),
                _ => None,
            };
            let failure = match general.option("failureBehavior") {
                Some("FAST") => Some("--fail-fast"),
                Some("AT_END") => Some("--fail-at-end"),
                Some("NEVER") => Some("--fail-never"),
                _ => None,
            };
            let checksum = match general.option("checksumPolicy") {
                Some("FAIL") => Some("--strict-checksums"),
                Some("WARN") => Some("--lax-checksums"),
                _ => None,
            };
            args.extend([level, failure, checksum].into_iter().flatten().map(str::to_owned));
            if let Some(threads) = self.text(general.option("threads"))? {
                args.extend(["-T".to_owned(), threads]);
            }
            if let Some(file) = self.path(general.option("userSettingsFile"))? {
                args.extend(["-s".to_owned(), path_from(self.root, file, &dir)]);
            }
            if let Some(repository) = self.path(general.option("localRepository"))? {
                args.push(format!("-Dmaven.repo.local={repository}"));
            }
            if general.option("customMavenHome").is_some_and(|home| !home.is_empty()) {
                ignored.push("Maven home".into());
            }
        }
        let command = crate::detect::wrapper(&dir, "mvnw", "mvnw.cmd", "mvn");
        let mut rc = config(name, "maven", command, args, None);
        rc.cwd = cwd.map(Into::into);
        rc.env.extend(env);
        Ok(rc)
    }

    // ------------------------------------------------------------- Gradle

    /// Tasks with their options (`:app:test --tests "shop.CartTest"`), then the arguments. They run
    /// in the folder of the build, where the wrapper is; a subproject is its `--project-dir`.
    fn gradle(&self, name: &str, c: &El, ignored: &mut Vec<String>) -> Res<RunConfig> {
        let settings = c.child("ExternalSystemSettings").ok_or(SkipReason::Invalid)?;
        // The linked project may be its build script.
        let project = settings.option("externalProjectPath").map(|path| match path.rsplit_once('/') {
            Some((dir, file)) if file.ends_with(".gradle") || file.ends_with(".gradle.kts") => {
                if !matches!(file, "build.gradle" | "build.gradle.kts") {
                    ignored.push(format!("build script {file}"));
                }
                dir
            }
            _ => path,
        });
        let (dir, _) = self.cwd(project)?;
        let wrapper = |dir: &Path| {
            let command = crate::detect::wrapper(dir, "gradlew", "gradlew.bat", "gradle");
            (command != "gradle").then_some(command)
        };
        let build = if wrapper(&dir).is_some() { &dir } else { self.gradle_build(&dir) };

        let tasks = settings.option_el("taskNames").and_then(|o| o.child("list"));
        let tasks = tasks.into_iter().flat_map(|l| l.children_named("option")).filter_map(|o| o.attr("value"));
        // Each value is one word, with the quotes it was typed in; one without them may have spaces.
        let unquote = |word: &str| {
            let inner = strip_quotes(word);
            let parsed = if inner == word { Vec::new() } else { parse_params(word, Quotes::Single) };
            <[String; 1]>::try_from(parsed).map_or_else(|_| inner.to_owned(), |[word]| word)
        };
        let mut words: Vec<String> = tasks
            .map(|task| match task.split_once('=') {
                Some((option, value)) if option.starts_with('-') => format!("{option}={}", unquote(value)),
                _ => unquote(task),
            })
            .filter(|task| !task.is_empty())
            .collect();
        words.extend(parse_params(settings.option("scriptParameters").unwrap_or_default(), Quotes::Single));
        if words.is_empty() {
            return Err(SkipReason::NothingToRun);
        }
        let mut args = self.gradle_args(&words, &dir)?;
        if build != dir
            && let Some(subproject) = relative_to(&dir, build)
        {
            args.insert(0, format!("--project-dir={subproject}"));
        }
        // They are for the Gradle daemon, not for the JVMs its tasks start as the form's are.
        if settings.option("vmOptions").is_some_and(|o| !o.trim().is_empty()) {
            ignored.push("VM options".into());
        }

        // A build without a wrapper uses the one of the project around it, as the Gradle tool window does.
        let around = build.ancestors().skip(1).take_while(|d| d.starts_with(self.root));
        let command = wrapper(build).or_else(|| {
            let found = around.into_iter().find_map(|d| Some(d.join(wrapper(d)?)))?;
            Some(path_from(self.root, found.to_string_lossy().into_owned(), build))
        });
        let mut rc = config(name, "gradle", command.unwrap_or_else(|| "gradle".into()), args, None);
        // As the detected one, which test files run with. The others only become test runs at launch.
        rc.is_test = rc.args == ["test"];
        let (_, cwd) = working_dir(self.root, &build.to_string_lossy());
        rc.env.extend(self.option_map(settings, "env")?);
        if cwd.as_ref().is_some_and(|dir| dir.is_absolute()) || rc.env.values().any(|value| self.names_project(value)) {
            self.machine_values.set(true);
        }
        rc.cwd = cwd.map(Into::into);
        rc.extras.include_system_env = settings.option("passParentEnvs") != Some("false");
        Ok(rc)
    }

    /// `words` with their variables replaced, for the project in `dir`.
    fn gradle_args(&self, words: &[String], dir: &Path) -> Res<Vec<String>> {
        // Gradle reads these paths from the project directory; a task may read its own from elsewhere.
        const PATHS: [&str; 5] = ["-I", "--init-script", "--include-build", "--project-cache-dir", "-c"];
        let mut args: Vec<String> = Vec::new();
        for word in words {
            let option = args.last().map_or("", String::as_str);
            // `$Middle$` in `--tests "Outer$Middle$Inner"` is a nested class.
            let test = option == "--tests" || word.starts_with("--tests=");
            let mut value = self.expand_with(word, if test { Unknown::Keep } else { Unknown::Skip })?;
            if PATHS.contains(&option) {
                value = path_from(self.root, file_url_path(&value), dir);
            }
            if self.names_project(&value) {
                self.machine_values.set(true);
            }
            args.push(value);
        }
        Ok(args)
    }

    /// Whether `value` has the opened folder's path, which only this machine has.
    fn names_project(&self, value: &str) -> bool {
        value.contains(&*self.root.to_string_lossy())
    }

    /// The folder of the Gradle build `dir` belongs to: the closest one with a settings file, or
    /// `dir` itself.
    fn gradle_build<'d>(&self, dir: &'d Path) -> &'d Path {
        dir.ancestors()
            .take_while(|d| d.starts_with(self.root))
            .find(|d| ["settings.gradle", "settings.gradle.kts"].iter().any(|file| d.join(file).is_file()))
            .unwrap_or(dir)
    }

    /// The values of `<option name="KEY"><list>` (or `<set>`)`<option value="…"/>…`.
    fn option_list(&self, c: &El, key: &str) -> Res<Vec<String>> {
        let items = c.option_el(key).into_iter().flat_map(|o| &o.children).flat_map(|l| l.children_named("option"));
        items
            .filter_map(|item| item.attr("value").map(str::trim).filter(|v| !v.is_empty()))
            .map(|v| self.expand_with(v, Unknown::Keep))
            .collect()
    }

    /// The entries of `<option name="KEY"><map><entry key="…" value="…"/>…`.
    fn option_map(&self, c: &El, key: &str) -> Res<Vec<(String, String)>> {
        let map = c.option_el(key).and_then(|o| o.child("map"));
        let entries = map.into_iter().flat_map(|m| m.children_named("entry"));
        entries
            .filter_map(|e| Some((e.attr("key").filter(|k| !k.is_empty())?, e.attr("value"))))
            .map(|(k, v)| Ok((k.to_owned(), self.expand_with(v.unwrap_or_default(), Unknown::Keep)?)))
            .collect()
    }

    // ------------------------------------------------------------- Shell

    /// A script file (with its interpreter) or script text, kept as the Shell Script form's fields.
    fn shell(&self, name: &str, c: &El) -> Res<RunConfig> {
        let (dir, cwd) = self.cwd(c.option("SCRIPT_WORKING_DIRECTORY"))?;
        let mut params = BTreeMap::new();
        // Both default to true when missing (`ShRunConfiguration.java:148-149`).
        let rc = if c.option("EXECUTE_SCRIPT_FILE") != Some("false") {
            let Some(path) = self.path(c.option("SCRIPT_PATH"))? else { return Err(SkipReason::NothingToRun) };
            let path = path_from(self.root, path, &dir);
            let options = self.text(c.option("SCRIPT_OPTIONS"))?.unwrap_or_default();
            let interpreter =
                self.path(c.option("INTERPRETER_PATH"))?.map(|i| path_from(self.root, i, &dir)).unwrap_or_default();
            let interpreter_options = self.text(c.option("INTERPRETER_OPTIONS"))?.unwrap_or_default();
            // Run directly, the script is the program: `./run.sh`, so it isn't looked up on the PATH.
            let path = if interpreter.is_empty() { dot_slash(path) } else { path };
            let (command, args) = if interpreter.is_empty() {
                (path.clone(), parse_params(&options, Quotes::Double))
            } else {
                let mut args = parse_params(&interpreter_options, Quotes::Double);
                args.push(path.clone());
                args.extend(parse_params(&options, Quotes::Double));
                (interpreter.clone(), args)
            };
            params.extend([
                ("mode".to_owned(), "file".to_owned()),
                ("path".to_owned(), path),
                ("options".to_owned(), options),
                ("interpreter".to_owned(), interpreter),
                ("interpreterOptions".to_owned(), interpreter_options),
            ]);
            config(name, "shell", command, args, None)
        } else {
            // IDEA writes `$PROJECT_DIR$` / `$USER_HOME$` into the text too; any other `$` is the shell's.
            let script = self.expand_with(c.option("SCRIPT_TEXT").unwrap_or_default().trim(), Unknown::Keep)?;
            if script.is_empty() {
                return Err(SkipReason::NothingToRun);
            }
            params.extend([("mode".to_owned(), "text".to_owned()), ("script".to_owned(), script.clone())]);
            config(name, "shell", script, Vec::new(), None)
        };
        let mut rc = rc;
        params.retain(|_, v| !v.is_empty());
        rc.extras.params = params;
        rc.cwd = cwd.map(Into::into);
        rc.extras.emulate_terminal = c.option("EXECUTE_IN_TERMINAL") != Some("false");
        self.envs(c, &mut rc);
        Ok(rc)
    }
}

/// Which quotes group words in a parameters field.
#[derive(Clone, Copy)]
enum Quotes {
    Double,
    Single,
}

/// IDEA's `ParametersListUtil.parse`: words split at whitespace, grouped by quotes (dropped);
/// a backslash escapes only a quote, so Windows paths (`C:\p\out`) keep theirs.
fn parse_params(line: &str, quotes: Quotes) -> Vec<String> {
    let is_quote = |c: char| c == '"' || (matches!(quotes, Quotes::Single) && c == '\'');
    let mut out = Vec::new();
    let mut token = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut non_empty = false;
    let mut chars = line.trim().chars().peekable();
    while let Some(c) = chars.next() {
        if quote.map_or(is_quote(c), |q| q == c) {
            if !escaped {
                quote = if quote.is_some() { None } else { Some(c) };
                non_empty = true;
                continue;
            }
            escaped = false;
        } else if c.is_whitespace() && quote.is_none() {
            if !token.is_empty() || non_empty {
                out.push(std::mem::take(&mut token));
                non_empty = false;
            }
            continue;
        } else if c == '\\'
            && let Some(&next) = chars.peek()
            && quote.map_or(is_quote(next), |q| q == next)
        {
            escaped = true;
            continue;
        }
        token.push(c);
    }
    if !token.is_empty() || non_empty {
        out.push(token);
    }
    out
}

/// A relative path as a program: `run.sh` → `./run.sh` (`../x` and rooted paths stay; `/opt/x`
/// has no drive on Windows but isn't relative either).
fn dot_slash(path: String) -> String {
    if Path::new(&path).has_root() || path.starts_with("./") || path.starts_with("../") {
        path
    } else {
        format!("./{path}")
    }
}

/// How IDEA joins a configuration's `.env` files (`File.pathSeparator`).
const PATH_SEPARATOR: char = if cfg!(windows) { ';' } else { ':' };

/// The `ENV_FILES` paths, joined with `separator` (intellij-community
/// `AbstractPythonRunConfiguration.java:303-304`, `:337`).
fn split_env_files(value: &str, separator: char) -> impl Iterator<Item = &str> {
    let mut rest = value;
    std::iter::from_fn(move || {
        if rest.is_empty() {
            return None;
        }
        let end = rest.match_indices(separator).find_map(|(end, _)| {
            let field = rest[..end].trim_start();
            if separator == ':' {
                // A URL's scheme and optional drive letter aren't list separators.
                let scheme = field.eq_ignore_ascii_case("file");
                let drive = field.strip_prefix("file:").is_some_and(|body| {
                    let body = body.trim_start_matches('/');
                    let body = body
                        .split_once('/')
                        .filter(|(host, _)| host.eq_ignore_ascii_case("localhost"))
                        .map_or(body, |(_, path)| path);
                    body.len() == 1 && body.as_bytes()[0].is_ascii_alphabetic()
                });
                if scheme || drive {
                    return None;
                }
            }
            Some(end)
        });
        let field = match end {
            Some(end) => {
                let field = &rest[..end];
                rest = &rest[end + separator.len_utf8()..];
                field
            }
            None => std::mem::take(&mut rest),
        };
        Some(field)
    })
    .filter(|f| !f.trim().is_empty())
}

/// The path a `file:` URL names, and `value` unchanged when it is not one.
///
/// IDEA writes path options as URLs (`file://$PROJECT_DIR$`), which expand to
/// `file://C:/project` on Windows: the drive letter lands where a URL's authority
/// belongs. Parsing that as a path yields `C:project`, a drive-relative path that
/// then resolves against the project directory instead of replacing it.
fn file_url_path(value: &str) -> String {
    let Some(rest) = value.strip_prefix("file:") else {
        return value.to_owned();
    };
    let rest = match rest.strip_prefix("//").and_then(|r| r.split_once('/')) {
        Some((host, path)) if host.eq_ignore_ascii_case("localhost") => path,
        _ => rest,
    };
    let body = rest.trim_start_matches('/');
    let drive = matches!(body.as_bytes(), [d, b':', ..] if d.is_ascii_alphabetic());
    if drive {
        body.to_owned()
    } else if rest.starts_with("//") && !rest.starts_with("///") {
        // A real authority (`file://server/share`): a UNC path.
        format!("//{body}")
    } else {
        format!("/{body}")
    }
}

/// Keywords without the quotes around them (`"not slow"` → `not slow`).
fn strip_quotes(s: &str) -> &str {
    let s = s.trim();
    for q in ['"', '\''] {
        if let Some(inner) = s.strip_prefix(q).and_then(|r| r.strip_suffix(q)) {
            return inner;
        }
    }
    s
}

/// Modules in `.idea/modules.xml` (0 without the file).
fn module_count(root: &Path) -> usize {
    let Some(doc) = std::fs::read_to_string(root.join(".idea/modules.xml")).ok().and_then(|t| parse(&t).ok()) else {
        return 0;
    };
    let components = std::iter::once(&doc).chain(doc.children.iter());
    components
        .filter(|c| c.name == "component" && c.attr("name") == Some("ProjectModuleManager"))
        .flat_map(|c| c.children_named("modules"))
        .map(|m| m.children_named("module").count())
        .sum()
}

/// The folder (relative, `""` for the project's own) of IDEA module `name`: a Maven module is
/// named after its `artifactId` (usually its folder), a Gradle one `<project>.<path>.<source set>`.
fn module_dir(root: &Path, name: &str) -> Option<String> {
    let folder = |dir: &Path| dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    // A Maven module is named after its artifactId, so that match wins over a folder of the same
    // name anywhere above it (a checkout folder named like a child module's artifactId).
    if let Some(dir) = find_module(root, &|dir: &Path| pom_artifact(dir).is_some_and(|a| a == name)) {
        return Some(dir);
    }
    if let Some(dir) = find_module(root, &|dir: &Path| folder(dir) == name) {
        return Some(dir);
    }
    let gradle = name.strip_suffix(".main").or_else(|| name.strip_suffix(".test")).unwrap_or(name);
    let last = gradle.rsplit('.').next().filter(|last| *last != name)?;
    find_module(root, &|dir: &Path| folder(dir) == last)
}

/// The shallowest build folder under `root` (itself included) that `names` accepts.
fn find_module(root: &Path, names: &dyn Fn(&Path) -> bool) -> Option<String> {
    const BUILDS: [&str; 3] = ["pom.xml", "build.gradle", "build.gradle.kts"];
    let mut level = vec![root.to_path_buf()];
    for _ in 0..5 {
        if let Some(found) = level.iter().find(|d| BUILDS.iter().any(|b| d.join(b).is_file()) && names(d)) {
            let rel = found.strip_prefix(root).ok()?;
            return Some(rel.to_string_lossy().replace('\\', "/"));
        }
        let mut next: Vec<PathBuf> = level
            .iter()
            .filter_map(|d| std::fs::read_dir(d).ok())
            .flat_map(|entries| entries.flatten().map(|e| e.path()))
            .filter(|p| p.is_dir())
            .filter(|p| {
                let n = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                !n.starts_with('.') && !["node_modules", "target", "build", "out", "src"].contains(&n.as_str())
            })
            .collect();
        next.sort();
        level = next;
    }
    None
}

/// The `artifactId` of the module's own `pom.xml` (not its parent's).
fn pom_artifact(dir: &Path) -> Option<String> {
    let pom = std::fs::read_to_string(dir.join("pom.xml")).ok()?;
    let own = match (pom.find("<parent>"), pom.find("</parent>")) {
        (Some(start), Some(end)) if start < end => format!("{}{}", &pom[..start], &pom[end..]),
        _ => pom,
    };
    let start = own.find("<artifactId>")? + "<artifactId>".len();
    let end = start + own[start..].find("</artifactId>")?;
    Some(own[start..end].trim().to_owned())
}

fn has_windows_drive(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn is_absolute_or_rooted(s: &str) -> bool {
    s.starts_with('/') || s.starts_with('\\') || has_windows_drive(s)
}

/// True when `runTypes.ts`'s `list(…, /[;\n]+/).map(trim)` would split or trim `entry`.
fn needs_flag_fallback(entry: &str) -> bool {
    entry.contains([';', '\n', '\r']) || entry.trim() != entry
}

/// Reports non-empty unmapped `<option>` entries under a Docker deployment `<settings>` block.
fn record_ignored_docker_options(settings: &El, known: &[&str], ignored: &mut Vec<String>) {
    for option in settings.children_named("option") {
        let Some(key) = option.attr("name") else { continue };
        if known.contains(&key) {
            continue;
        }
        let has_value = option.attr("value").is_some_and(|v| !v.trim().is_empty());
        let has_items = option.child("list").is_some_and(|l| !l.children.is_empty())
            || option.children.iter().any(|c| c.name != "list");
        if has_value || has_items {
            ignored.push(key.into());
        }
    }
}

/// `--settings` from PyCharm's "Settings" field: a file (`mysite/settings/dev.py`, relative to
/// the project) becomes its module relative to the working directory; a module stays as it is.
fn settings_module(value: &str, root: &Path, dir: &Path) -> String {
    let Some(stem) = value.strip_suffix(".py") else { return value.to_owned() };
    let file = normalize(&root.join(stem));
    let rel = file.strip_prefix(dir).map(Path::to_path_buf).unwrap_or_else(|_| PathBuf::from(stem));
    rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join(".")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_elements_attributes_and_escapes() {
        let doc = parse(
            "<?xml version=\"1.0\"?>\n<project><component name=\"RunManager\"><configuration name=\"a &amp; b\">\
             <option name=\"SCRIPT_TEXT\" value=\"echo 1&#10;echo 2\" /></configuration></component></project>",
        )
        .unwrap();
        assert_eq!(doc.name, "project");
        let c = &doc.children[0].children[0];
        assert_eq!(c.attr("name"), Some("a & b"));
        assert_eq!(c.option("SCRIPT_TEXT"), Some("echo 1\necho 2"));
        assert!(parse("<a><b></a>").is_err());
    }

    #[test]
    fn file_urls_become_paths_whatever_the_drive_letter_looks_like() {
        // IDEA on Windows: the drive letter sits where the authority belongs.
        assert_eq!(file_url_path("file://C:/p"), "C:/p");
        assert_eq!(file_url_path(r"file://C:\p"), r"C:\p");
        assert_eq!(file_url_path("file:///C:/p"), "C:/p");
        assert_eq!(file_url_path("file:///p/a"), "/p/a");
        assert_eq!(file_url_path("file://server/share"), "//server/share");
        // Not a URL: left alone, including a bare Windows path.
        assert_eq!(file_url_path(r"C:\p"), r"C:\p");
        assert_eq!(file_url_path("/p/a"), "/p/a");
        assert_eq!(file_url_path(""), "");
    }

    #[test]
    fn file_urls_preserve_paths_and_treat_localhost_as_local() {
        for (url, expected) in [
            ("file:///p/100%20", "/p/100%20"),
            ("file:///p/a%E4", "/p/a%E4"),
            ("file:///p/a b/中.py", "/p/a b/中.py"),
            ("file://C:/a b/é", "C:/a b/é"),
            ("file:///C:/a%20b", "C:/a%20b"),
            ("file://localhost/p/a%20b", "/p/a%20b"),
            ("file://localhost/C:/a%20b", "C:/a%20b"),
            ("file://LOCALHOST/p", "/p"),
            ("file://server/share/a%20b", "//server/share/a%20b"),
            ("file:///p/%2520", "/p/%2520"),
            ("/p/a%20b", "/p/a%20b"),
            ("relative%20path", "relative%20path"),
            ("https://localhost/a%20b", "https://localhost/a%20b"),
        ] {
            assert_eq!(file_url_path(url), expected, "{url}");
        }
    }

    /// The property the bug broke: `working_dir` joins its `cwd` onto the project
    /// directory, so a URL that reads as a relative path resolves inside it instead
    /// of replacing it.
    #[test]
    fn file_urls_name_absolute_paths() {
        let absolute = if cfg!(windows) {
            vec!["file://C:/p", "file:///C:/p", r"file://C:\p", "file://server/share"]
        } else {
            vec!["file:///p/a", "file://server/share"]
        };
        for url in absolute {
            let path = file_url_path(url);
            assert!(Path::new(&path).is_absolute(), "{url} became {path:?}, which is not absolute");
        }
    }

    #[test]
    fn env_files_split_on_the_path_separator() {
        assert_eq!(
            split_env_files("$PROJECT_DIR$/.env:$PROJECT_DIR$/.env.local", ':').collect::<Vec<_>>(),
            ["$PROJECT_DIR$/.env", "$PROJECT_DIR$/.env.local"]
        );
        assert_eq!(
            split_env_files(r"C:\p\.env;C:\p\.env.local", ';').collect::<Vec<_>>(),
            [r"C:\p\.env", r"C:\p\.env.local"]
        );
        assert_eq!(
            split_env_files("file://$PROJECT_DIR$/.env:file://localhost/p/a%20b:.env.local", ':').collect::<Vec<_>>(),
            ["file://$PROJECT_DIR$/.env", "file://localhost/p/a%20b", ".env.local"]
        );
        assert_eq!(
            split_env_files("file://C:/p/.env:file:///D:/p/.env:file://localhost/E:/p/.env%3Adev", ':')
                .collect::<Vec<_>>(),
            ["file://C:/p/.env", "file:///D:/p/.env", "file://localhost/E:/p/.env%3Adev"]
        );
        assert_eq!(
            split_env_files("file://C:/p/.env;file://localhost/C:/p/.env.local", ';').collect::<Vec<_>>(),
            ["file://C:/p/.env", "file://localhost/C:/p/.env.local"]
        );
        assert_eq!(split_env_files("", ':').count(), 0);
        assert_eq!(PATH_SEPARATOR, if cfg!(windows) { ';' } else { ':' });
    }

    #[test]
    fn parameters_split_like_idea() {
        let p = |s: &str| parse_params(s, Quotes::Double);
        assert_eq!(p(r"--out C:\p\out \\srv\share"), [r"--out", r"C:\p\out", r"\\srv\share"]);
        assert_eq!(p(r#" a "b c" "" d\"e "f\"g" "#), ["a", "b c", "", r#"d"e"#, r#"f"g"#]);
        assert_eq!(p("'a b'"), ["'a", "b'"]);
        assert_eq!(parse_params("-k 'a b' \"c d\"", Quotes::Single), ["-k", "a b", "c d"]);
        assert!(p("   ").is_empty());
    }

    #[test]
    fn macros_and_settings_modules() {
        let cx = Cx {
            root: Path::new("/p"),
            project_dir: Path::new("/p"),
            home: Some("/home/me".into()),
            modules: 1,
            machine_values: Cell::new(false),
        };
        assert_eq!(cx.expand("$PROJECT_DIR$/src $5 a$b").unwrap(), "/p/src $5 a$b");
        assert_eq!(cx.expand("$ModuleFileDir$/src").unwrap(), "/p/src");
        assert_eq!(cx.expand_with("cd $PROJECT_DIR$ && $PATH$", Unknown::Keep).unwrap(), "cd /p && $PATH$");
        assert!(!cx.machine_values.get());
        assert_eq!(dot_slash("run.sh".into()), "./run.sh");
        assert_eq!(dot_slash("../run.sh".into()), "../run.sh");
        assert_eq!(dot_slash("/opt/run.sh".into()), "/opt/run.sh");
        assert_eq!(cx.expand("$USER_HOME$/.venvs").unwrap(), "/home/me/.venvs");
        assert!(cx.machine_values.get());
        assert_eq!(
            cx.expand("$MAVEN_REPOSITORY$/x"),
            Err(SkipReason::PathVariable { variable: "$MAVEN_REPOSITORY$".into() })
        );
        assert_eq!(
            settings_module("src/mysite/settings/dev.py", Path::new("/p"), Path::new("/p/src")),
            "mysite.settings.dev"
        );
        assert_eq!(settings_module("mysite.settings.dev", Path::new("/p"), Path::new("/p")), "mysite.settings.dev");
        assert_eq!(json_string("\"tests\""), "tests");
        let several = Cx { modules: 2, ..cx };
        assert_eq!(
            several.expand("$MODULE_DIR$/x"),
            Err(SkipReason::SeveralModules { variable: "$MODULE_DIR$".into() })
        );
        assert_eq!(
            several.expand("$ModuleFileDir$/x"),
            Err(SkipReason::SeveralModules { variable: "$ModuleFileDir$".into() })
        );
        assert_eq!(several.expand("$PROJECT_DIR$/x").unwrap(), "/p/x");
        assert_eq!(strip_quotes("\"not slow\""), "not slow");
        assert_eq!(strip_quotes("'a or b'"), "a or b");
        assert_eq!(strip_quotes("plain"), "plain");
        assert_eq!(regex_escape("adds 1+1 (sum)"), r"adds 1\+1 \(sum\)");
    }
}
