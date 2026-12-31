//! Build › Build Project / Rebuild / Build Module / Build Artifacts: picks the
//! build system of the project (or of the file's module), runs it in the
//! background with cancellation and parses the compiler output into messages
//! for the Build tool window, the Problems view and the editor.

mod android;
pub(crate) mod fingerprint;
pub use fingerprint::invalidate_linked_inputs;
mod launch_resources;
mod linked;
mod linked_launch;
mod modules;
mod parse;
mod single;
mod structure;
mod tsc_watch;
mod up_to_date;

pub use android::AndroidSources;
pub use fingerprint::{LaunchFingerprint, builds_outside, launch_fingerprint, menu_fingerprint};
pub use launch_resources::process_launch_resources;
pub use linked::{prepare_linked_launch, uses_linked_artifacts};
pub(crate) use modules::{forget_maven_build, forget_maven_modules, forget_reactor};
pub use modules::{record_left_builds, record_module_build};
pub use single::{
    SingleFileTarget, compile_file_plan, compile_file_plan_cancellable, find_javac, gradle_compile_file_plan,
    gradle_source_set, has_gradle_file_target, javac_step, maven_system_classpath, module_classpath,
    module_classpath_without_build, module_classpaths, single_file_classpath, single_file_target,
};
pub use structure::{
    StructureBuildContext, StructureJdk, StructureRoots, artifact_file, artifact_output, language_release,
    structure_build, structure_build_war, structure_compile_file_plan, structure_outputs, structure_plan,
    structure_war_plan, structure_web_artifacts,
};
pub use tsc_watch::{tsc_watch, tsc_watch_roots};
pub use up_to_date::{class_files_stamp, forget_menu_builds, menu_up_to_date, record_menu_build};

use crate::process::{self, Stream};
use crate::{BuildModel, maven};
use ide_core::build_jobs::append_default_jobs;
use ide_core::maven_config::MavenConfig;
use ide_core::settings::{CMakeProfile, split_build_args};
use ide_core::{CancellationToken, Diagnostic, IdeError, IdeResult, Pos, Range, Severity};
use parse::{ColUnit, Format, OutputParser, RawMessage};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

/// Diagnostics source of build messages in the Problems view and the editor.
pub const DIAGNOSTICS_SOURCE: &str = "build";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum BuildKind {
    /// Incremental compile of sources and tests.
    Build,
    /// Clean, then build.
    Rebuild,
    /// Package the outputs (`package`, `assemble`, `cargo build --release`, `npm run build`).
    Artifacts,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum BuildSystem {
    Maven,
    Gradle,
    Cargo,
    Go,
    #[serde(rename = "typescript")]
    TypeScript,
    #[serde(rename = "cmake")]
    CMake,
    #[serde(rename = "dotnet")]
    Dotnet,
    Sbt,
    /// A Java project without a build tool, compiled from its Project Structure.
    Javac,
}

/// A command run when a step is cancelled, to end what it started outside this machine's process
/// tree: a `docker run` that dies leaves its container building.
#[derive(Clone, Debug, PartialEq)]
pub struct Cleanup {
    pub program: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

/// One command of a build.
#[derive(Clone, Debug, PartialEq)]
pub struct BuildStep {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    /// The progress line of a step whose console echo is a long launcher (`cmake --build build`
    /// inside a `docker run …`); the command line itself when unset.
    pub progress: Option<String>,
    /// Run when the step is cancelled: the launcher dies, what it started may not.
    pub cleanup: Option<Cleanup>,
    format: Format,
    /// Folders created before the command runs (a compiler's output).
    mkdirs: Vec<PathBuf>,
    /// Work done in the IDE instead of a command, with its console title.
    action: Option<(structure::Action, String)>,
    /// The linked Gradle build ([`crate::GradleModel::dir`]) a Gradle command runs.
    gradle_build: Option<String>,
    /// See [`BuildStep::java_build`].
    java_build: Option<(BuildSystem, String)>,
    /// The arguments that leave out the modules that didn't change.
    narrowed: Vec<String>,
    /// The Android modules it builds.
    android: Option<AndroidSources>,
}

impl BuildStep {
    fn new(program: impl Into<String>, args: &[&str], cwd: &Path, format: Format) -> Self {
        BuildStep {
            program: program.into(),
            args: args.iter().map(|a| (*a).to_owned()).collect(),
            cwd: cwd.to_path_buf(),
            env: BTreeMap::new(),
            progress: None,
            cleanup: None,
            format,
            mkdirs: Vec::new(),
            action: None,
            gradle_build: None,
            java_build: None,
            narrowed: Vec::new(),
            android: None,
        }
    }

    /// It for every module, also those that didn't change.
    pub fn whole(mut self) -> Self {
        // The last ones: the user's own options come before.
        let narrowed = self.args.windows(self.narrowed.len().max(1)).rposition(|args| args == self.narrowed);
        if let Some(at) = narrowed {
            self.args.drain(at..at + self.narrowed.len());
        }
        self
    }

    fn action(action: structure::Action, root: &Path) -> Self {
        let title = action.display(root);
        BuildStep { action: Some((action, title)), ..Self::new("", &[], root, Format::Gradle) }
    }

    /// A CMake configure/build invocation, parsed as compiler output in the Build view.
    pub fn cmake(program: &str, args: Vec<String>, cwd: PathBuf, env: BTreeMap<String, String>) -> Self {
        Self { args, env, ..Self::new(program, &[], &cwd, Format::Gcc) }
    }

    /// The linked Maven reactor or Gradle build a step of Build Project builds, by the key the IDE's
    /// Java build has for it.
    pub fn java_build(&self) -> Option<(BuildSystem, &str)> {
        self.java_build.as_ref().map(|(system, key)| (*system, key.as_str()))
    }

    /// What the status bar shows while the step runs.
    pub fn progress_message(&self) -> String {
        self.progress.clone().unwrap_or_else(|| self.display())
    }

    /// The command line as echoed in the console.
    pub fn display(&self) -> String {
        if let Some((_, title)) = &self.action {
            return title.clone();
        }
        let program = Path::new(&self.program).file_name().map_or(self.program.clone(), |n| n.to_string_lossy().into());
        std::iter::once(program)
            .chain(self.args.iter().map(|a| if a.contains(' ') { format!("\"{a}\"") } else { a.clone() }))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct BuildPlan {
    pub system: BuildSystem,
    /// Tree root title: `demo` / `Build module 'core'`.
    pub title: String,
    pub steps: Vec<BuildStep>,
}

impl BuildPlan {
    /// Tells the Gradle commands which Android modules their build has: those print more than
    /// compiler messages (resources, manifests, R8).
    pub fn add_android(&mut self, builds: &[crate::ReportedBuild]) {
        for step in &mut self.steps {
            let Some(build) = step.gradle_build.as_ref().and_then(|dir| builds.iter().find(|b| b.dir == *dir)) else {
                continue;
            };
            step.android = AndroidSources::new(&step.cwd, build.projects.iter());
            if step.android.is_some() {
                step.format = Format::AndroidGradle;
            }
        }
    }

    pub fn is_android(&self) -> bool {
        self.steps.iter().any(|s| s.android.is_some())
    }
}

/// A compiler message in IDE coordinates (0-based line, UTF-16 column).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BuildMessage {
    pub severity: Severity,
    pub text: String,
    /// Absolute path; `None` for messages about the build itself.
    pub path: Option<ide_core::IpcPath>,
    pub range: Option<Range>,
    pub code: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BuildEvent {
    /// The build starts: its tree root.
    Started {
        system: BuildSystem,
        title: String,
    },
    /// A command starts (echoed in the console).
    Step {
        command: String,
        cwd: ide_core::IpcPath,
    },
    /// Console output (one or more lines, each ending in `\n`).
    Output {
        text: String,
        stderr: bool,
    },
    Message {
        message: BuildMessage,
    },
    /// Status bar progress; `fraction` 0..1 or `None` when indeterminate.
    Progress {
        message: String,
        fraction: Option<f32>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BuildResult {
    pub system: BuildSystem,
    pub title: String,
    pub success: bool,
    pub errors: u32,
    pub warnings: u32,
    pub duration_ms: f64,
    pub messages: Vec<BuildMessage>,
    /// Class folders of the modules the IDE's Java build built, which can be apart from the build
    /// tool's; empty for other builds.
    pub output_dirs: Vec<String>,
}

// ---------------------------------------------------------------- planning

fn has(dir: &Path, names: &[&str]) -> bool {
    names.iter().any(|n| dir.join(n).is_file())
}

fn detect_dir(dir: &Path, model: &BuildModel, root: &Path, auto_discover_maven: bool) -> Option<BuildSystem> {
    let rel = rel_str(root, dir);
    if model.maven.as_ref().is_some_and(|m| m.projects.iter().any(|p| p.dir == rel))
        || (auto_discover_maven && has(dir, &["pom.xml"]))
    {
        Some(BuildSystem::Maven)
    } else if model.gradle_for_module(root, dir).is_some()
        || has(dir, &["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"])
    {
        Some(BuildSystem::Gradle)
    } else if sbt_project_for_module(root, model, dir).is_some() || has(dir, &["build.sbt"]) {
        Some(BuildSystem::Sbt)
    } else if dotnet_target(dir).is_some() {
        Some(BuildSystem::Dotnet)
    } else if has(dir, &["Cargo.toml"]) {
        Some(BuildSystem::Cargo)
    } else if has(dir, &["go.mod", "go.work"]) {
        Some(BuildSystem::Go)
    } else if has(dir, &["tsconfig.json", "package.json"]) {
        Some(BuildSystem::TypeScript)
    } else if has(dir, &["CMakeLists.txt"]) {
        Some(BuildSystem::CMake)
    } else {
        None
    }
}

/// Resolves a workspace-relative or absolute directory with native path separators.
fn subdir(root: &Path, rel: &str) -> PathBuf {
    root.join(rel).components().collect()
}

fn rel_str(root: &Path, dir: &Path) -> String {
    dir.strip_prefix(root).unwrap_or(dir).to_string_lossy().replace('\\', "/")
}

/// Directories from `file`'s folder up to `root` (inclusive).
fn ancestors_within<'a>(root: &'a Path, file: &'a Path) -> impl Iterator<Item = &'a Path> {
    let start = if file.is_dir() { Some(file) } else { file.parent() };
    start.into_iter().flat_map(Path::ancestors).take_while(move |d| d.starts_with(root))
}

pub struct PlanSettings {
    /// The active CMake profile.
    pub cmake: Option<CMakeProfile>,
    /// Whether a POM outside the loaded model can select Maven.
    pub auto_discover_maven: bool,
}

/// Narrows a Maven `Build` of the project to the modules changed since the last one.
pub struct Narrowing<'a> {
    /// Holds the records of the last build.
    pub cache: &'a Path,
    /// The IDE's Java build takes the Maven projects: only a build it left to Maven speaks for the
    /// outputs of one.
    pub left_only: bool,
    /// Set by [`plan`] when it narrows: the inputs of the modules left out. What earlier builds reported in
    /// these files still holds, and this build won't report it again.
    pub unchanged: HashSet<PathBuf>,
}

/// The build of `root`, or of the module containing `file` (Build Module / Recompile).
/// Without `narrowing`, a project build runs every module.
pub fn plan(
    root: &Path,
    model: &BuildModel,
    kind: BuildKind,
    file: Option<&Path>,
    settings: Option<PlanSettings>,
    narrowing: Option<&mut Narrowing>,
    cancel: &CancellationToken,
) -> IdeResult<BuildPlan> {
    let project_name = root.file_name().map_or_else(|| "project".to_owned(), |n| n.to_string_lossy().into_owned());
    let auto_discover_maven = settings.as_ref().is_none_or(|s| s.auto_discover_maven);
    let cmake = settings.and_then(|s| s.cmake);
    let module_dir = match file {
        Some(f) => {
            let maven_dirs = model.maven.iter().flat_map(|m| m.projects.iter().map(|p| normalize(&root.join(&p.dir))));
            let gradle_dirs = model.gradle.iter().flat_map(|g| {
                std::iter::once(normalize(&root.join(&g.dir)))
                    .chain(g.projects.iter().map(|p| normalize(&root.join(&p.dir))))
            });
            let sbt_dirs = model.sbt.iter().flat_map(|b| {
                let build_dir = root.join(&b.dir);
                std::iter::once(normalize(&build_dir))
                    .chain(b.projects.iter().map(move |p| normalize(&build_dir.join(&p.dir))))
            });
            let scope = maven_dirs
                .chain(gradle_dirs)
                .chain(sbt_dirs)
                .filter(|dir| f.starts_with(dir))
                .max_by_key(|dir| dir.components().count())
                .unwrap_or_else(|| root.to_path_buf());
            let dir = ancestors_within(&scope, f)
                .find(|d| detect_dir(d, model, root, auto_discover_maven).is_some())
                .ok_or_else(|| IdeError::not_found(format!("{} is not in a module", f.display())))?;
            Some(dir.to_path_buf())
        }
        None => None,
    };
    let dir = module_dir.clone().unwrap_or_else(|| root.to_path_buf());
    let has_gradle = !model.gradle.is_empty();
    let has_maven = model.maven.as_ref().is_some_and(|m| !m.projects.is_empty());
    let has_sbt = !model.sbt.is_empty();
    // A root `package.json` that only holds scripts compiles nothing: the builds below it do.
    let scripts_only = module_dir.is_none() && (has_gradle || has_maven || has_sbt) && !has(&dir, &["tsconfig.json"]);
    let direct_system = detect_dir(&dir, model, root, auto_discover_maven)
        .filter(|system| !(scripts_only && *system == BuildSystem::TypeScript));
    // A folder of sibling projects has no build file itself; build every discovered project in it.
    let system = direct_system
        .or(has_gradle.then_some(BuildSystem::Gradle))
        .or(has_maven.then_some(BuildSystem::Maven))
        .or(has_sbt.then_some(BuildSystem::Sbt))
        .ok_or_else(|| {
            IdeError::not_found(
                "no supported build system (Maven, Gradle, sbt, .NET, Cargo, Go, TypeScript, CMake) found",
            )
        })?;
    let module = module_dir.as_deref().filter(|d| *d != root);
    let title = match module {
        Some(d) => format!(
            "{}: build module '{}'",
            project_name,
            d.file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned())
        ),
        None => project_name,
    };
    let steps = if module_dir.is_none()
        && direct_system.is_none()
        && (has_gradle as u8 + has_maven as u8 + has_sbt as u8) > 1
    {
        let mut combined = Vec::new();
        if has_gradle {
            combined.extend(gradle_steps(root, model, kind, None)?);
        }
        if has_maven {
            combined.extend(maven_steps(root, model, kind, None, narrowing, cancel)?);
        }
        if has_sbt {
            combined.extend(sbt_steps(root, model, kind, None));
        }
        combined
    } else {
        match system {
            BuildSystem::Maven => maven_steps(root, model, kind, module_dir.as_deref(), narrowing, cancel)?,
            BuildSystem::Gradle => gradle_steps(root, model, kind, module_dir.as_deref())?,
            BuildSystem::Sbt => sbt_steps(root, model, kind, module_dir.as_deref()),
            BuildSystem::Cargo => cargo_steps(&dir, kind),
            // Go builds the file's package (a module holds many); a directory target builds itself.
            BuildSystem::Go => {
                let pkg = file.map(|f| if f.is_dir() { f } else { f.parent().unwrap_or(f) }).unwrap_or(&dir);
                go_steps(pkg, kind)?
            }
            BuildSystem::TypeScript => ts_steps(&dir, kind),
            BuildSystem::CMake => cmake_steps(&dir, kind, cmake.as_ref()),
            BuildSystem::Dotnet => dotnet_steps(&dir, kind, file)?,
            // Never detected from a folder: it comes from the Project Structure (`structure_plan`).
            BuildSystem::Javac => return Err(IdeError::invalid("no build tool to run")),
        }
    };
    Ok(BuildPlan { system, title, steps })
}

pub(super) fn maven_steps(
    root: &Path,
    model: &BuildModel,
    kind: BuildKind,
    module: Option<&Path>,
    narrowing: Option<&mut Narrowing>,
    cancel: &CancellationToken,
) -> IdeResult<Vec<BuildStep>> {
    let fallback;
    let m = match &model.maven {
        Some(m) => m,
        None => {
            fallback = maven::load(root);
            &fallback
        }
    };
    let goals: &[&str] = match kind {
        BuildKind::Build => &["test-compile"],
        BuildKind::Rebuild => &["clean", "test-compile"],
        BuildKind::Artifacts => &["package", "-DskipTests"],
    };
    // The IDE's compile builds are not coverage runs. JaCoCo's offline `instrument`
    // rewrites target/classes in `process-classes`; `jacoco.skip` prevents that in this
    // build. It does not restore classes instrumented by an earlier build: Rebuild's
    // `clean` removes those, while an incremental Build can still reuse them.
    let skip_jacoco = matches!(kind, BuildKind::Build | BuildKind::Rebuild);
    let tops: Vec<&maven::MavenProject> = m.projects.iter().filter(|p| !p.aggregated).collect();
    if tops.is_empty() {
        return Err(IdeError::not_found("no Maven project found"));
    }
    let step = |p: &maven::MavenProject, extra: &[String]| {
        let mut s = BuildStep::new(
            &p.command,
            &["-B", "-Dstyle.color=never", maven::LOCAL_REPO_TRACKING_ARG],
            &subdir(root, &p.dir),
            Format::Maven,
        );
        s.args.extend(p.pom_args().into_iter().flatten().map(str::to_owned));
        s.args.extend(p.options.iter().cloned());
        if skip_jacoco {
            s.args.push("-Djacoco.skip=true".into());
        }
        s.args.extend(extra.iter().cloned());
        s.args.extend(goals.iter().map(|g| (*g).to_owned()));
        s.env = p.env.clone();
        s.java_build = Some((BuildSystem::Maven, p.reactor_cache_key()));
        offer_local_parents(m, p, &mut s)?;
        linked::enable_if_linked(&mut s)?;
        if kind != BuildKind::Artifacts && has_shaded_module(root, m, p) {
            add_shaded_jars(&mut s)?;
        }
        Ok(s)
    };
    let Some(module) = module else {
        if kind == BuildKind::Build
            && let Some(narrowing) = narrowing
            && let Some(steps) = modules::narrowed_maven_steps(narrowing, root, m, &step, cancel)?
        {
            return Ok(steps);
        }
        return tops.iter().map(|p| step(p, &[])).collect();
    };
    // The reactor root containing the module builds it with what it depends on (`-pl … -am`).
    let rel = rel_str(root, module);
    let Some(target) = m.projects.iter().find(|p| p.dir == rel) else {
        return Err(IdeError::not_found("no linked Maven project found for module"));
    };
    let top = maven_reactor(m, &rel).ok_or_else(|| IdeError::not_found("no linked Maven project found for module"))?;
    if let Some(pl) = maven::module_selector(root, top, target) {
        return Ok(vec![step(top, &["-pl".into(), pl, "-am".into()])?]);
    }
    Ok(vec![step(top, &[])?])
}

fn gradle_steps(root: &Path, model: &BuildModel, kind: BuildKind, module: Option<&Path>) -> IdeResult<Vec<BuildStep>> {
    if module.is_none() && !model.gradle.is_empty() {
        return Ok(model.gradle.iter().flat_map(|g| gradle_step(root, g, kind, None)).collect());
    }
    let g = module
        .and_then(|m| model.gradle_for_module(root, m))
        .ok_or_else(|| IdeError::not_found("module does not belong to a linked Gradle build"))?;
    Ok(gradle_step(root, g, kind, module))
}

fn gradle_step(root: &Path, g: &crate::GradleModel, kind: BuildKind, module: Option<&Path>) -> Vec<BuildStep> {
    let project = module.and_then(|m| {
        let rel = rel_str(root, m);
        g.projects.iter().find(|p| p.dir == rel)
    });
    let prefix = project.filter(|p| p.path != ":").map(|p| format!("{}:", p.path)).unwrap_or_default();
    let compile = || {
        let compiled: Vec<&crate::GradleProject> = match project {
            Some(p) => vec![p],
            // A task name alone runs in every project of the opened build that has it.
            None => g.projects.iter().filter(|p| p.build.is_none()).collect(),
        };
        if compiled.iter().any(|p| p.android) {
            compiled.into_iter().flat_map(android_build_tasks).collect()
        } else {
            vec![format!("{prefix}classes"), format!("{prefix}testClasses")]
        }
    };
    let tasks: Vec<String> = match kind {
        BuildKind::Build => compile(),
        BuildKind::Rebuild => std::iter::once(format!("{prefix}clean")).chain(compile()).collect(),
        BuildKind::Artifacts => vec![format!("{prefix}assemble")],
    };
    let mut s = BuildStep::new(&g.command, &["--console=plain"], &subdir(root, &g.dir), Format::Gradle);
    s.args.extend(tasks);
    s.env = g.env.clone();
    s.gradle_build = Some(g.dir.clone());
    s.java_build = Some((BuildSystem::Gradle, crate::jbuild::gradle_key(g)));
    vec![s]
}

/// The tasks that build `project` of a build with Android modules, which have no `classes`:
/// the selected variant of an Android module, the classes of a JVM one.
fn android_build_tasks(project: &crate::GradleProject) -> Vec<String> {
    let path = project.path.trim_end_matches(':');
    let has = |name: &str| project.tasks.iter().any(|t| t.name == name);
    if !project.android {
        return ["classes", "testClasses"].into_iter().filter(|t| has(t)).map(|t| format!("{path}:{t}")).collect();
    }
    let Some(variant) = project.android_variant.as_deref().map(crate::android::cap) else {
        return vec![format!("{path}:assemble")];
    };
    let tests = Some(format!("compile{variant}UnitTestSources")).filter(|t| has(t));
    std::iter::once(format!("assemble{variant}")).chain(tests).map(|t| format!("{path}:{t}")).collect()
}

fn sbt_project_for_module<'a>(
    root: &Path,
    model: &'a BuildModel,
    module: &Path,
) -> Option<(&'a crate::SbtBuild, &'a crate::SbtProject)> {
    let module = normalize(module);
    model
        .sbt
        .iter()
        .flat_map(|build| build.projects.iter().map(move |project| (build, project)))
        .filter(|(build, project)| normalize(&root.join(&build.dir).join(&project.dir)) == module)
        .max_by_key(|(build, _)| root.join(&build.dir).components().count())
}

/// sbt: compile main and test sources of each build, or only the selected project.
fn sbt_steps(root: &Path, model: &BuildModel, kind: BuildKind, module: Option<&Path>) -> Vec<BuildStep> {
    let step = |command: &str, cwd: &Path, prefix: &str| {
        let tasks: Vec<String> = match kind {
            BuildKind::Build => vec!["compile".into(), "Test/compile".into()],
            BuildKind::Rebuild => vec!["clean".into(), "compile".into(), "Test/compile".into()],
            BuildKind::Artifacts => vec!["package".into()],
        };
        let mut s = BuildStep::new(command, &["-batch", "-Dsbt.color=false"], cwd, Format::Gradle);
        s.args.extend(tasks.into_iter().map(|t| format!("{prefix}{t}")));
        s
    };
    if let Some(module) = module {
        if let Some((build, project)) = sbt_project_for_module(root, model, module) {
            let prefix = if project.root { String::new() } else { format!("{}/", project.id) };
            return vec![step(&build.command, &subdir(root, &build.dir), &prefix)];
        }
        return vec![step("sbt", module, "")];
    }
    if model.sbt.is_empty() {
        return vec![step("sbt", root, "")];
    }
    model.sbt.iter().map(|build| step(&build.command, &subdir(root, &build.dir), "")).collect()
}

fn cargo_steps(dir: &Path, kind: BuildKind) -> Vec<BuildStep> {
    let build = |release: bool| {
        let mut args = vec!["build", "--all-targets", "--message-format=json"];
        if release {
            args = vec!["build", "--release", "--message-format=json"];
        }
        args.extend(["--manifest-path", "Cargo.toml"]);
        BuildStep::new("cargo", &args, dir, Format::Cargo)
    };
    match kind {
        BuildKind::Build => vec![build(false)],
        BuildKind::Rebuild => {
            vec![BuildStep::new("cargo", &["clean", "--manifest-path", "Cargo.toml"], dir, Format::Cargo), build(false)]
        }
        BuildKind::Artifacts => vec![build(true)],
    }
}

/// CLion's Build Project for a CMake project: configures the build directory when it has no
/// `CMakeCache.txt` or no File API reply yet, then `cmake --build` (`--clean-first` to rebuild), one job per
/// logical CPU unless the profile's build arguments choose a count. The directory and
/// options come from the CMake profile; without one, a configured directory of the project
/// (the first by name), else `build`, as the generated run configurations use.
fn cmake_steps(dir: &Path, kind: BuildKind, profile: Option<&CMakeProfile>) -> Vec<BuildStep> {
    let build_dir = match profile {
        Some(p) if !p.build_dir.trim().is_empty() => p.build_dir.trim().to_owned(),
        Some(p) if p.build_type.is_empty() => "cmake-build-default".into(),
        Some(p) => format!("cmake-build-{}", p.build_type.to_lowercase()),
        None => {
            let mut configured: Vec<String> = std::fs::read_dir(dir)
                .into_iter()
                .flatten()
                .flatten()
                .filter(|e| e.path().join("CMakeCache.txt").is_file())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect();
            configured.sort();
            configured.into_iter().next().unwrap_or_else(|| "build".into())
        }
    };
    let build_type = profile.map_or("Debug", |p| p.build_type.as_str());
    let env = profile.map(|p| p.env.clone()).unwrap_or_default();
    // CLion's build options accept cache variables, which only a configure takes.
    let (build_defines, build_options) = profile.map(|p| split_build_args(&p.build_args)).unwrap_or_default();
    let mut steps = Vec::new();
    let preset = profile.and_then(|p| p.preset.as_ref());
    // The profile's toolchain may bring its own cmake.
    let cmake = profile.and_then(|p| p.cmake_program.as_ref()).map_or("cmake".into(), |c| c.to_string_lossy());
    let cmake = cmake.as_ref();
    let build_path = dir.join(&build_dir);
    let cache = std::fs::read_to_string(build_path.join("CMakeCache.txt")).unwrap_or_default();
    let fresh = !build_path.join("CMakeCache.txt").is_file();
    // Configured without the File API queries (by another tool, or before they were written):
    // configure again so the targets, and their run configurations, become known. A cache that
    // does not hold the profile's cache variables keeps the values it wrote, so configure for
    // those too: skipping it would build with the old ones and say nothing.
    if fresh
        || !ide_core::settings::cache_holds(&cache, &build_defines)
        || !build_path.join(ide_core::cmake_file_api::REPLY).is_dir()
    {
        // Best effort: without the queries the build still runs. Ninja targets can already be
        // listed; the reply is what fills sources, cache variables and the other generators.
        let _ = ide_core::cmake_file_api::write_queries(&build_path);
        let mut configure = match preset {
            // The preset sets the generator and cache variables.
            Some(preset) => BuildStep::new(cmake, &["--preset", &preset.configure], dir, Format::Gcc),
            None => {
                let mut configure = BuildStep::new(cmake, &["-S", ".", "-B", &build_dir], dir, Format::Gcc);
                // A configured directory keeps its generator (CMake refuses another one) and,
                // without a profile, its build type.
                if let Some(p) = profile.filter(|p| fresh && !p.generator.trim().is_empty()) {
                    configure.args.extend(["-G".into(), p.generator.clone()]);
                }
                if fresh || profile.is_some() {
                    configure.args.push(format!("-DCMAKE_BUILD_TYPE={build_type}"));
                }
                configure
            }
        };
        configure.args.push("-DCMAKE_EXPORT_COMPILE_COMMANDS=ON".into());
        configure.args.extend(profile.map(|p| p.cmake_args.clone()).unwrap_or_default());
        configure.args.extend(build_defines);
        configure.env = env.clone();
        steps.push(configure);
    }
    let mut build = match preset.and_then(|p| p.build.as_deref()) {
        Some(build) => BuildStep::new(cmake, &["--build", "--preset", build], dir, Format::Gcc),
        None => {
            let mut build = BuildStep::new(cmake, &["--build", &build_dir], dir, Format::Gcc);
            // CLion's "Default" build type: no configuration at all.
            if !build_type.is_empty() {
                build.args.extend(["--config".into(), build_type.into()]);
            }
            build
        }
    };
    if kind == BuildKind::Rebuild {
        build.args.push("--clean-first".into());
    }
    build.args.extend(build_options);
    append_default_jobs(&mut build.args);
    build.env = env;
    steps.push(build);
    steps
}

/// Project build for a folder of independent Go modules, after the root's own
/// build and any Java Project Structure have both been ruled out.
pub fn go_modules_plan(
    root: &Path,
    kind: BuildKind,
    skip_dir: &dyn Fn(&Path) -> bool,
    cancel: &CancellationToken,
) -> IdeResult<Option<BuildPlan>> {
    // Never recover a broken workspace by building unlisted modules.
    if has(root, &["go.mod", "go.work"]) {
        return Ok(None);
    }
    let modules = ide_core::go::discover_modules(root, skip_dir, cancel);
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if modules.is_empty() {
        return Ok(None);
    }
    let steps = modules.iter().flat_map(|dir| go_module_steps(dir, kind)).collect();
    let title = root.file_name().map_or_else(|| "project".to_owned(), |n| n.to_string_lossy().into_owned());
    Ok(Some(BuildPlan { system: BuildSystem::Go, title, steps }))
}

fn go_steps(dir: &Path, kind: BuildKind) -> IdeResult<Vec<BuildStep>> {
    if dir.join("go.work").is_file() {
        let work_file = ide_core::canonicalize(dir.join("go.work"))?;
        let modules = ide_core::go::work_modules(&std::fs::read_to_string(dir.join("go.work"))?);
        if modules.is_empty() {
            return Err(IdeError::invalid("The Go workspace contains no modules"));
        }
        let mut steps = Vec::new();
        for module in modules {
            let module = dir.join(module);
            if !module.join("go.mod").is_file() {
                return Err(IdeError::not_found(format!("Go workspace module has no go.mod: {}", module.display())));
            }
            // Go compares workspace membership against cwd paths lexically.
            let module = ide_core::canonicalize(module)?;
            let mut module_steps = go_module_steps(&module, kind);
            for step in &mut module_steps {
                step.env.insert("GOWORK".into(), work_file.to_string_lossy().into_owned());
            }
            steps.extend(module_steps);
        }
        return Ok(steps);
    }
    Ok(go_module_steps(dir, kind))
}

fn go_module_steps(dir: &Path, kind: BuildKind) -> Vec<BuildStep> {
    let module_root = dir.ancestors().find(|d| d.join("go.mod").is_file()).unwrap_or(dir);
    let target = if module_root == dir { "./...".to_owned() } else { format!("./{}/...", rel_str(module_root, dir)) };
    let mut args = vec!["build"];
    if kind == BuildKind::Rebuild {
        args.push("-a");
    }
    let mut s = BuildStep::new("go", &args, module_root, Format::Go);
    s.args.push(target);
    vec![s]
}

fn has_build_script(dir: &Path) -> bool {
    std::fs::read(dir.join("package.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .is_some_and(|v| v.pointer("/scripts/build").is_some_and(serde_json::Value::is_string))
}

/// The solution (`.sln` / `.slnx`) or project (`.csproj` / `.fsproj` / `.vbproj`) file `dir`
/// builds: a solution first, then a project; the first by name when there are several.
fn dotnet_target(dir: &Path) -> Option<PathBuf> {
    let mut files: Vec<PathBuf> =
        std::fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).filter(|p| p.is_file()).collect();
    files.sort();
    let ext = |p: &Path| p.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    let solution = files.iter().find(|p| matches!(ext(p).as_str(), "sln" | "slnx"));
    solution.or_else(|| files.iter().find(|p| matches!(ext(p).as_str(), "csproj" | "fsproj" | "vbproj"))).cloned()
}

/// Whether the `dotnet` CLI can drive `file`: solutions and projects without legacy .NET
/// Framework markers. A non-SDK-style project (`<Project xmlns="…msbuild/2003">`, like the New
/// Project templates check, or one declaring `TargetFrameworkVersion`) targets the full .NET
/// Framework, whose MSBuild the CLI cannot run — its build dies in `GenerateResource` (MSB4216).
fn builds_with_dotnet(file: &Path) -> bool {
    let ext = file.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if matches!(ext.as_str(), "sln" | "slnx") {
        return true;
    }
    let Ok(src) = std::fs::read_to_string(file) else { return true };
    let Ok(doc) = roxmltree::Document::parse(&src) else { return true };
    let root = doc.root_element();
    if !root.tag_name().name().eq_ignore_ascii_case("Project") || root.has_attribute("Sdk") {
        return true;
    }
    let legacy_namespace =
        root.namespaces().any(|ns| ns.uri() == "http://schemas.microsoft.com/developer/msbuild/2003");
    // Matches the New Project templates' SDK-style check.
    !legacy_namespace && !src.to_ascii_lowercase().contains("<targetframeworkversion")
}

/// The actionable error for a legacy .NET Framework project, which the `dotnet` CLI cannot build.
fn dotnet_framework_error(file: &Path) -> IdeError {
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    IdeError::invalid(format!(
        "{name} is a legacy .NET Framework project and the dotnet CLI can only build SDK-style projects; \
         build it with the full .NET Framework MSBuild from Visual Studio or the Build Tools, or convert it to an SDK-style project"
    ))
}

/// `dotnet build` of `file` when it is a solution or project in `dir` (a run configuration's
/// project), else of the directory's solution or project; Rebuild skips incremental builds,
/// Build Artifacts publishes. The summary that repeats every message is left out.
fn dotnet_steps(dir: &Path, kind: BuildKind, file: Option<&Path>) -> IdeResult<Vec<BuildStep>> {
    let given = file.filter(|f| {
        f.parent() == Some(dir)
            && f.is_file()
            && f.extension().is_some_and(|e| {
                matches!(
                    e.to_string_lossy().to_ascii_lowercase().as_str(),
                    "sln" | "slnx" | "csproj" | "fsproj" | "vbproj"
                )
            })
    });
    let target = given
        .map(Path::to_path_buf)
        .or_else(|| dotnet_target(dir))
        .ok_or_else(|| IdeError::not_found("no .NET solution or project found"))?;
    if !builds_with_dotnet(&target) {
        return Err(dotnet_framework_error(&target));
    }
    let target = target.file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    let verb = if kind == BuildKind::Artifacts { "publish" } else { "build" };
    let mut step = BuildStep::new("dotnet", &[verb, &target, "-nologo", "-clp:NoSummary"], dir, Format::Msbuild);
    if kind == BuildKind::Rebuild {
        step.args.push("--no-incremental".into());
    }
    // The classic console logger prints the canonical `file(line,col): error` lines; the
    // terminal logger (.NET 8+) only appears on a terminal, but rules it out for older SDKs too.
    step.env.insert("MSBUILDTERMINALLOGGER".into(), "off".into());
    Ok(vec![step])
}

/// A `dotnet` command the .NET tool window runs on a solution or project file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DotnetCommand {
    Build,
    Clean,
    Restore,
}

/// `dotnet build` / `clean` / `restore` of one solution or project file, followed by `options`
/// (`--configuration`, `--framework`, `-p:…`).
pub fn dotnet_command_plan(file: &Path, command: DotnetCommand, options: &[String]) -> IdeResult<BuildPlan> {
    let verb = match command {
        DotnetCommand::Build => "build",
        DotnetCommand::Clean => "clean",
        DotnetCommand::Restore => "restore",
    };
    dotnet_file_plan(file, verb, true, options)
}

/// `dotnet publish` of one project file with the publish dialog's `options` (`-p:PublishProfile=…`,
/// or `--configuration` / `--runtime` / `--output`).
pub fn dotnet_publish_plan(file: &Path, options: &[String]) -> IdeResult<BuildPlan> {
    dotnet_file_plan(file, "publish", false, options)
}

/// `dotnet ef <args>` on the migrations in `project`, run by `startup`. The startup project is built
/// first: `dotnet ef` only says "Build failed", while `dotnet build` reports where.
pub fn dotnet_ef_plan(project: &Path, startup: &Path, framework: &str, args: &[String]) -> IdeResult<BuildPlan> {
    let framework: Vec<String> =
        if framework.is_empty() { Vec::new() } else { vec!["--framework".into(), framework.into()] };
    let mut plan = dotnet_file_plan(startup, "build", false, &framework)?;
    // Validates the migrations project too.
    let dir = dotnet_file_plan(project, "ef", false, &[])?.steps.remove(0).cwd;
    let mut step = BuildStep::new("dotnet", &["ef"], &dir, Format::Msbuild);
    step.args.extend_from_slice(args);
    step.args.extend(["--project".into(), project.to_string_lossy().into_owned()]);
    step.args.extend(["--startup-project".into(), startup.to_string_lossy().into_owned()]);
    step.args.extend(framework);
    step.args.push("--no-build".into());
    let command = args.iter().take(2).map(String::as_str).collect::<Vec<_>>().join(" ");
    let name = project.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    plan.title = format!("dotnet ef {command} {name}");
    plan.steps.push(step);
    Ok(plan)
}

/// `t4 <template>`: `dotnet-t4` (the program, found by the host) renders a `.tt` template next to
/// itself, to the file its `output` directive names (`.txt` without one).
pub fn t4_plan(program: &Path, template: &Path) -> IdeResult<BuildPlan> {
    let ext = template.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    let (Some(dir), Some(name), true) = (template.parent(), template.file_name(), ext == "tt") else {
        return Err(IdeError::invalid("T4 runs a .tt template"));
    };
    if !template.is_file() {
        return Err(IdeError::not_found(format!("{} does not exist", template.display())));
    }
    let name = name.to_string_lossy();
    let step = BuildStep::new(program.to_string_lossy(), &[&name], dir, Format::T4);
    Ok(BuildPlan { system: BuildSystem::Dotnet, title: format!("t4 {name}"), steps: vec![step] })
}

fn dotnet_file_plan(file: &Path, verb: &str, solutions: bool, options: &[String]) -> IdeResult<BuildPlan> {
    let ext = file.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    let accepted = match ext.as_str() {
        "csproj" | "fsproj" | "vbproj" => true,
        "sln" | "slnx" => solutions,
        _ => false,
    };
    let (Some(dir), Some(name), true) = (file.parent(), file.file_name(), accepted) else {
        return Err(IdeError::invalid(if solutions {
            format!("dotnet {verb} needs a solution or a C#, F# or VB project")
        } else {
            format!("dotnet {verb} needs a C#, F# or VB project")
        }));
    };
    if !file.is_file() {
        return Err(IdeError::not_found(format!("{} does not exist", file.display())));
    }
    // Restore stays on the dotnet CLI (NuGet works for legacy projects); build/publish cannot.
    if matches!(verb, "build" | "publish") && !builds_with_dotnet(file) {
        return Err(dotnet_framework_error(file));
    }
    let name = name.to_string_lossy();
    let mut step = BuildStep::new("dotnet", &[verb, &name, "-nologo", "-clp:NoSummary"], dir, Format::Msbuild);
    step.args.extend_from_slice(options);
    step.env.insert("MSBUILDTERMINALLOGGER".into(), "off".into());
    Ok(BuildPlan { system: BuildSystem::Dotnet, title: format!("dotnet {verb} {name}"), steps: vec![step] })
}

/// `dotnet format` of a solution or C# / VB project file; `verify` only reports what it would
/// change and fails when there is anything.
pub fn dotnet_format_plan(file: &Path, verify: bool) -> IdeResult<BuildPlan> {
    let ext = file.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    let (Some(dir), Some(name), true) =
        (file.parent(), file.file_name(), matches!(ext.as_str(), "sln" | "slnx" | "csproj" | "vbproj"))
    else {
        return Err(IdeError::invalid("dotnet format needs a solution or a C# / VB project"));
    };
    if !file.is_file() {
        return Err(IdeError::not_found(format!("{} does not exist", file.display())));
    }
    let name = name.to_string_lossy();
    // Verbose output names the files it changed; verifying changes none.
    let options: &[&str] = if verify { &["--verify-no-changes"] } else { &["--verbosity", "normal"] };
    let mut step = BuildStep::new("dotnet", &["format", &name], dir, Format::Msbuild);
    step.args.extend(options.iter().map(|o| (*o).to_owned()));
    step.env.insert("MSBUILDTERMINALLOGGER".into(), "off".into());
    Ok(BuildPlan { system: BuildSystem::Dotnet, title: format!("dotnet format {name}"), steps: vec![step] })
}

fn ts_steps(dir: &Path, kind: BuildKind) -> Vec<BuildStep> {
    let script = has_build_script(dir);
    if script && (kind == BuildKind::Artifacts || !dir.join("tsconfig.json").is_file()) {
        return vec![BuildStep::new(
            ide_core::project_roots::package_manager(dir),
            &["run", "build"],
            dir,
            Format::Tsc,
        )];
    }
    let local = dir.ancestors().map(|d| d.join("node_modules/.bin/tsc")).find(|p| p.is_file());
    let program = local.map_or_else(|| "tsc".to_owned(), |p| p.to_string_lossy().into_owned());
    vec![BuildStep::new(program, &["--noEmit", "--pretty", "false", "-p", "."], dir, Format::Tsc)]
}

// ---------------------------------------------------------------- running

/// Project paths as the UI knows them: compilers may print the canonical path
/// (`/private/tmp/…` for `/tmp/…`).
struct PathMap {
    root: PathBuf,
    canonical: Option<PathBuf>,
}

impl PathMap {
    fn new(root: &Path) -> Self {
        let canonical = ide_core::canonicalize(root).ok().filter(|c| c != root);
        PathMap { root: root.to_path_buf(), canonical }
    }

    fn resolve(&self, printed: &str, cwd: &Path, base: Option<&str>) -> PathBuf {
        let p = Path::new(printed);
        let abs = if p.is_absolute() {
            p.to_path_buf()
        } else {
            // rustc prints workspace members' files relative to the workspace root, above
            // the member's manifest directory (`base`) when a member is built on its own.
            let in_base = base.and_then(|b| Path::new(b).ancestors().map(|a| a.join(p)).find(|c| c.exists()));
            in_base.unwrap_or_else(|| cwd.join(p))
        };
        let abs = normalize(&abs);
        match &self.canonical {
            Some(c) => abs.strip_prefix(c).map(|r| self.root.join(r)).unwrap_or(abs),
            None => abs,
        }
    }
}

/// Removes `.` and resolvable `..` components without touching the file system.
pub(crate) fn normalize(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir if out.file_name().is_some() => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// Line texts of files, for converting printed columns to UTF-16.
#[derive(Default)]
struct Lines {
    files: HashMap<PathBuf, Option<Vec<String>>>,
}

impl Lines {
    fn line(&mut self, path: &Path, line: u32) -> Option<&str> {
        let lines = self.files.entry(path.to_path_buf()).or_insert_with(|| {
            std::fs::read(path).ok().map(|b| String::from_utf8_lossy(&b).lines().map(str::to_owned).collect())
        });
        lines.as_ref()?.get(line as usize).map(String::as_str)
    }
}

/// 1-based column in `unit` → 0-based UTF-16 column of `text`.
fn utf16_col(text: Option<&str>, col: u32, unit: ColUnit) -> u32 {
    let n = col.saturating_sub(1);
    let Some(text) = text else { return n };
    match unit {
        ColUnit::Utf16 => n,
        ColUnit::Char => {
            text.chars().take(n as usize).map(|c| c.len_utf16() as u32).sum::<u32>()
                + n.saturating_sub(text.chars().count() as u32)
        }
        ColUnit::Byte => {
            let mut b = n as usize;
            while b > 0 && b < text.len() && !text.is_char_boundary(b) {
                b -= 1;
            }
            let b = b.min(text.len());
            text[..b].encode_utf16().count() as u32 + (n as usize).saturating_sub(text.len()) as u32
        }
    }
}

/// UTF-16 length of the identifier starting at UTF-16 column `col` of `text`.
fn identifier_len(text: &str, col: u32) -> u32 {
    let mut at = 0;
    let mut len = 0;
    for c in text.chars() {
        if at >= col {
            if !(c.is_alphanumeric() || c == '_' || c == '$') {
                break;
            }
            len += c.len_utf16() as u32;
        }
        at += c.len_utf16() as u32;
    }
    len
}

fn resolve(raw: RawMessage, cwd: &Path, paths: &PathMap, lines: &mut Lines) -> BuildMessage {
    let path = raw.path.as_deref().map(|p| paths.resolve(p, cwd, raw.base.as_deref()));
    let range = match (&path, raw.line) {
        (Some(p), Some(line)) => {
            let l = line - 1;
            let start_col = raw.col.map_or(0, |c| utf16_col(lines.line(p, l), c, raw.unit));
            let end = match (raw.end_line, raw.end_col) {
                (Some(el), Some(ec)) if el >= line => {
                    let el = el - 1;
                    Pos::new(el, utf16_col(lines.line(p, el), ec, raw.unit))
                }
                // A point: underline the identifier there, like the compilers' carets.
                _ => {
                    let word = lines.line(p, l).map_or(0, |t| identifier_len(t, start_col));
                    Pos::new(l, start_col + word)
                }
            };
            Some(Range::new(Pos::new(l, start_col), end))
        }
        _ => None,
    };
    BuildMessage { severity: raw.severity, text: raw.text, path: path.map(Into::into), range, code: raw.code }
}

fn progress_of(line: &str) -> Option<(String, Option<f32>)> {
    let line = line.trim();
    if let Some((name, i, total)) = crate::sync::maven_building(line) {
        return Some((format!("Building {name}"), Some((i.saturating_sub(1) as f32 / total.max(1) as f32).min(1.0))));
    }
    if let Some(task) = line.strip_prefix("> Task ") {
        return Some((format!("Running {}", task.split_whitespace().next().unwrap_or(task)), None));
    }
    if let Some(krate) = line.strip_prefix("Compiling ") {
        return Some((format!("Compiling {}", krate.split_whitespace().next().unwrap_or(krate)), None));
    }
    None
}

/// One build at a time per project root. Two overlapping starts of the same
/// project (e.g. duplicate analyzer generations of one server, #10362) each
/// spawn a compile against the same `target/classes`, and the two processes
/// clear and overwrite each other's output. The later build waits here for its
/// turn instead of racing the one already running.
static BUILD_SLOTS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();

fn build_slot(root: &Path) -> Arc<Mutex<()>> {
    let map = BUILD_SLOTS.get_or_init(|| Mutex::new(HashMap::new()));
    let key = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    Arc::clone(map.lock().unwrap().entry(key).or_default())
}

/// The IDE's Java build and Maven write the same output folders. Builds of the former share
/// them (locks of their own keep them apart); a Maven build has them for itself.
static MAVEN_OUTPUTS: OnceLock<Mutex<HashMap<PathBuf, Arc<RwLock<()>>>>> = OnceLock::new();

pub(crate) const WAITING: &str = "Waiting for the running build of this project";

pub(crate) fn maven_outputs(root: &Path) -> Arc<RwLock<()>> {
    let map = MAVEN_OUTPUTS.get_or_init(|| Mutex::new(HashMap::new()));
    let key = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    Arc::clone(map.lock().unwrap().entry(key).or_default())
}

/// Waits for the project root's build turn. A cancelled build gives the turn
/// up without taking it; a poisoned slot (a build panicked mid-step) still
/// hands out the lock so later builds are not wedged forever.
fn acquire_build_turn<'a>(
    slot: &'a Mutex<()>,
    cancel: &CancellationToken,
    on_wait: impl FnOnce(),
) -> IdeResult<std::sync::MutexGuard<'a, ()>> {
    acquire_turn(|| slot.try_lock(), cancel, on_wait)
}

pub(crate) fn acquire_turn<G>(
    try_lock: impl Fn() -> std::sync::TryLockResult<G>,
    cancel: &CancellationToken,
    on_wait: impl FnOnce(),
) -> IdeResult<G> {
    let mut on_wait = Some(on_wait);
    loop {
        match try_lock() {
            Ok(guard) => return Ok(guard),
            Err(std::sync::TryLockError::WouldBlock) => {
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                if let Some(said) = on_wait.take() {
                    said();
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(std::sync::TryLockError::Poisoned(p)) => return Ok(p.into_inner()),
        }
    }
}

/// Runs `f` inside the project root's unified build queue so Gradle Sync, Build Project,
/// Android App Run, and Android Preview compile/extract tasks never race each other.
pub fn with_build_slot<T>(
    root: &Path,
    cancel: &CancellationToken,
    on_wait: impl FnOnce(),
    f: impl FnOnce() -> IdeResult<T>,
) -> IdeResult<T> {
    let slot = build_slot(root);
    let _turn = acquire_build_turn(&slot, cancel, on_wait)?;
    f()
}

/// Runs `plan`, streaming console output, messages and progress to `on_event`.
/// Returns `cancelled` when `cancel` fires (the processes are killed).
pub fn run(
    root: &Path,
    plan: &BuildPlan,
    cancel: &CancellationToken,
    on_event: &(dyn Fn(BuildEvent) + Sync),
) -> IdeResult<BuildResult> {
    let outputs = maven_outputs(root);
    // Taken before the build slot, as the IDE's Java build does.
    let runs_maven = |s: &BuildStep| s.format == Format::Maven;
    let _outputs = (plan.system == BuildSystem::Maven || plan.steps.iter().any(runs_maven))
        .then(|| {
            acquire_turn(
                || outputs.try_write(),
                cancel,
                || {
                    on_event(BuildEvent::Progress { message: WAITING.into(), fraction: None });
                },
            )
        })
        .transpose()?;
    run_sharing_outputs(root, plan, cancel, on_event)
}

/// [`run`] from inside the IDE's Java build, which holds the outputs already.
pub(crate) fn run_sharing_outputs(
    root: &Path,
    plan: &BuildPlan,
    cancel: &CancellationToken,
    on_event: &(dyn Fn(BuildEvent) + Sync),
) -> IdeResult<BuildResult> {
    let slot = build_slot(root);
    let _turn = acquire_build_turn(&slot, cancel, || {
        on_event(BuildEvent::Progress { message: WAITING.into(), fraction: None })
    })?;
    let started = Instant::now();
    on_event(BuildEvent::Started { system: plan.system, title: plan.title.clone() });
    let paths = PathMap::new(root);
    let mut lines = Lines::default();
    let mut messages: Vec<BuildMessage> = Vec::new();
    let mut seen: HashSet<(Option<PathBuf>, Option<Range>, String)> = HashSet::new();
    let mut success = true;
    let mut last_error_line = String::new();
    for step in &plan.steps {
        let command = step.display();
        let step_command = match step.cwd.strip_prefix(root).ok().filter(|r| !r.as_os_str().is_empty()) {
            Some(rel) => format!("{command}  (in {})", rel.to_string_lossy().replace('\\', "/")),
            None => command.clone(),
        };
        on_event(BuildEvent::Step { command: step_command, cwd: step.cwd.clone().into() });
        on_event(BuildEvent::Progress { message: step.progress_message(), fraction: None });
        if let Some((action, _)) = &step.action {
            match action.run(cancel) {
                Ok(text) => {
                    if !text.is_empty() {
                        on_event(BuildEvent::Output { text: format!("{text}\n"), stderr: false });
                    }
                    continue;
                }
                Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled => return Err(e),
                Err(e) => {
                    let m = BuildMessage {
                        severity: Severity::Error,
                        text: e.message.clone(),
                        path: None,
                        range: None,
                        code: None,
                    };
                    on_event(BuildEvent::Output { text: format!("{}\n", e.message), stderr: true });
                    on_event(BuildEvent::Message { message: m.clone() });
                    messages.push(m);
                    success = false;
                    break;
                }
            }
        }
        for dir in &step.mkdirs {
            if let Err(e) = std::fs::create_dir_all(dir) {
                tracing::debug!(dir = %dir.display(), %e, "cannot create the build output folder");
            }
        }
        // One for each stream of an Android build, whose tools use both.
        let mut parsers = [OutputParser::new(step.format), OutputParser::new(step.format)];
        let mut emit = |raws: Vec<RawMessage>, messages: &mut Vec<BuildMessage>| {
            for mut raw in raws {
                if let Some(android) = &step.android {
                    android.place(&mut raw);
                }
                let m = resolve(raw, &step.cwd, &paths, &mut lines);
                let text = step.android.as_ref().map_or_else(|| m.text.clone(), |a| a.without_variants(&m.text));
                if seen.insert((m.path.clone().map(Into::into), m.range, text)) {
                    on_event(BuildEvent::Message { message: m.clone() });
                    messages.push(m);
                }
            }
        };
        let out = process::run_bounded(&step.program, &step.args, &step.cwd, &step.env, cancel, |stream, line| {
            let parsed = parsers[usize::from(stream == Stream::Stderr && step.android.is_some())].feed(line);
            match parsed.console {
                Some(text) if text.is_empty() => {}
                Some(text) => on_event(BuildEvent::Output { text, stderr: stream == Stream::Stderr }),
                None => {
                    on_event(BuildEvent::Output { text: format!("{line}\n"), stderr: stream == Stream::Stderr });
                    if let Some((message, fraction)) = progress_of(line) {
                        on_event(BuildEvent::Progress { message, fraction });
                    }
                }
            }
            let stripped = parse::strip_ansi(line);
            if !stripped.trim().is_empty() && !stripped.starts_with('{') {
                last_error_line = stripped;
            }
            emit(parsed.messages, &mut messages);
        });
        let out = match out {
            Ok(out) => out,
            Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled => {
                // The killed launcher left what it started running: a container, not a child.
                // A token of its own: this one is cancelled, so it would stop the cleanup too.
                if let Some(cleanup) = &step.cleanup {
                    let _ = process::run_bounded(
                        &cleanup.program,
                        &cleanup.args,
                        &step.cwd,
                        &cleanup.env,
                        &CancellationToken::new(),
                        |_, _| {},
                    );
                }
                return Err(e);
            }
            Err(e) => {
                let m = BuildMessage {
                    severity: Severity::Error,
                    text: e.message.clone(),
                    path: None,
                    range: None,
                    code: None,
                };
                on_event(BuildEvent::Output { text: format!("{}\n", e.message), stderr: true });
                on_event(BuildEvent::Message { message: m.clone() });
                messages.push(m);
                success = false;
                break;
            }
        };
        for parser in &mut parsers {
            emit(parser.finish(), &mut messages);
        }
        let code = if out.success { "0" } else { "non-zero" };
        on_event(BuildEvent::Output { text: format!("\nProcess finished with exit code {code}\n"), stderr: false });
        if !out.success {
            success = false;
            if !messages.iter().any(|m| m.severity == Severity::Error) {
                let summary = crate::sync::error_summary(&out);
                let text = if summary.is_empty() { last_error_line.clone() } else { summary };
                let m = BuildMessage { severity: Severity::Error, text, path: None, range: None, code: None };
                on_event(BuildEvent::Message { message: m.clone() });
                messages.push(m);
            }
            break;
        }
    }
    let count = |s: Severity| messages.iter().filter(|m| m.severity == s).count() as u32;
    Ok(BuildResult {
        system: plan.system,
        title: plan.title.clone(),
        success,
        errors: count(Severity::Error),
        warnings: count(Severity::Warning),
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
        messages,
        output_dirs: Vec::new(),
    })
}

/// Messages of a build whose output arrives line by line (an Xcode or Gradle run configuration),
/// each reported once: xcodebuild prints a message for every architecture and again on retries.
pub struct OutputMessages {
    /// One for each stream: their lines arrive in any order. `xcodebuild`'s share the first.
    parsers: [OutputParser; 2],
    cwd: PathBuf,
    paths: PathMap,
    lines: Lines,
    seen: HashSet<(Option<PathBuf>, Option<Range>, String)>,
    /// The Android modules, for a Gradle build of them.
    android: Option<AndroidSources>,
    /// Gradle printed `BUILD SUCCESSFUL`; its other stream may still bring messages.
    succeeded: bool,
    /// The build is over; what follows is the app's console.
    done: bool,
}

impl OutputMessages {
    /// `xcodebuild` started in `cwd`.
    pub fn xcodebuild(root: &Path, cwd: &Path) -> Self {
        Self::new(root, cwd, Format::Xcode)
    }

    /// Gradle started in `cwd`, building the modules of `android`.
    pub fn android_gradle(root: &Path, cwd: &Path, android: AndroidSources) -> Self {
        OutputMessages { android: Some(android), ..Self::new(root, cwd, Format::AndroidGradle) }
    }

    /// Relative paths resolve against `cwd`; paths under `root`'s canonical form map back to `root`.
    fn new(root: &Path, cwd: &Path, format: Format) -> Self {
        OutputMessages {
            parsers: [OutputParser::new(format), OutputParser::new(format)],
            cwd: cwd.to_path_buf(),
            paths: PathMap::new(root),
            lines: Lines::default(),
            seen: HashSet::new(),
            android: None,
            succeeded: false,
            done: false,
        }
    }

    /// Messages completed by `line` (without its line break) of stdout or `stderr`.
    pub fn feed(&mut self, stderr: bool, line: &str) -> Vec<BuildMessage> {
        if self.done {
            return Vec::new();
        }
        let result = parse::strip_ansi(line);
        let result = result.trim();
        if self.android.is_some() {
            self.succeeded |= result.starts_with("BUILD SUCCESSFUL in ");
        } else if result.len() > 6 && result.starts_with("** ") && result.ends_with(" **") {
            self.done = true;
            return self.finish();
        }
        let raws = self.parsers[usize::from(stderr && self.android.is_some())].feed(line).messages;
        self.resolve(raws)
    }

    /// The run's next step begins: after a successful Gradle build, both of its streams have ended
    /// and the app is next. Before the result it means nothing (the command echoed as it starts).
    pub fn step(&mut self) -> Vec<BuildMessage> {
        if !self.succeeded || self.done {
            return Vec::new();
        }
        self.done = true;
        self.finish()
    }

    /// The messages still waiting for detail lines.
    pub fn finish(&mut self) -> Vec<BuildMessage> {
        let raws = self.parsers.iter_mut().flat_map(OutputParser::finish).collect();
        self.resolve(raws)
    }

    fn resolve(&mut self, raws: Vec<RawMessage>) -> Vec<BuildMessage> {
        raws.into_iter()
            .map(|mut raw| {
                if let Some(android) = &self.android {
                    android.place(&mut raw);
                }
                let mut m = resolve(raw, &self.cwd, &self.paths, &mut self.lines);
                // xcodebuild prints the folder it was started in, which may be a symlink to the project.
                if let Some(path) = m.path.clone().map(PathBuf::from)
                    && !path.starts_with(&self.paths.root)
                    && let Ok(real) = ide_core::canonicalize(&path)
                    && let Some(real) = real.to_str()
                {
                    let mapped = self.paths.resolve(real, &self.cwd, None);
                    if mapped.starts_with(&self.paths.root) {
                        m.path = Some(mapped.into());
                    }
                }
                m
            })
            .filter(|m| {
                let text = self.android.as_ref().map_or_else(|| m.text.clone(), |a| a.without_variants(&m.text));
                self.seen.insert((m.path.clone().map(Into::into), m.range, text))
            })
            .collect()
    }
}

/// Per-file editor / Problems diagnostics of the messages that have a position.
pub fn diagnostics(messages: &[BuildMessage]) -> BTreeMap<PathBuf, Vec<Diagnostic>> {
    diagnostics_from(messages, DIAGNOSTICS_SOURCE)
}

/// [`diagnostics`] reported by `source`.
pub fn diagnostics_from(messages: &[BuildMessage], source: &str) -> BTreeMap<PathBuf, Vec<Diagnostic>> {
    let mut out: BTreeMap<PathBuf, Vec<Diagnostic>> = BTreeMap::new();
    for m in messages {
        let (Some(path), Some(range)) = (&m.path, m.range) else { continue };
        out.entry(path.to_path_buf()).or_default().push(Diagnostic {
            range,
            severity: m.severity,
            message: m.text.clone(),
            source: Some(source.to_owned()),
            code: m.code.clone(),
            unnecessary: false,
            deprecated: false,
            server: Some(source.to_owned()),
        });
    }
    out
}

// ---------------------------------------------------------------- JVM launches of non-Java modules

/// Whether the JVM module at `module` has Kotlin, Groovy or Scala sources, which jdtls does not compile.
pub fn has_non_java_sources(module: &Path) -> bool {
    has_non_java_sources_with(module, true, maven::NonJavaCompilers::all())
}

/// Whether `module/src` contains non-Java JVM sources compiled by `compilers`.
/// Skips `src/*/resources` directories (runtime scripts and test fixtures are resources, not
/// compiled sources) and, when `include_tests` is false, skips test source sets (`src/test`,
/// `src/testFixtures`, `src/androidTest`).
fn has_non_java_sources_with(module: &Path, include_tests: bool, compilers: maven::NonJavaCompilers) -> bool {
    if !compilers.any() {
        return false;
    }
    fn walk(
        dir: &Path,
        depth_from_src: u32,
        max_depth: u32,
        include_tests: bool,
        compilers: maven::NonJavaCompilers,
    ) -> bool {
        let Ok(entries) = std::fs::read_dir(dir) else { return false };
        entries.flatten().any(|e| {
            let p = e.path();
            if p.is_dir() {
                if max_depth == 0 {
                    return false;
                }
                let name = e.file_name();
                if depth_from_src == 0
                    && !include_tests
                    && (name == "test" || name == "testFixtures" || name == "androidTest")
                {
                    return false;
                }
                if depth_from_src == 1 && name == "resources" {
                    return false;
                }
                walk(&p, depth_from_src + 1, max_depth - 1, include_tests, compilers)
            } else {
                p.extension().and_then(|x| x.to_str()).is_some_and(|x| compilers.matches_ext(x))
            }
        })
    }
    walk(&module.join("src"), 0, 12, include_tests, compilers)
}

fn reactor_projects<'a>(m: &'a maven::MavenModel, top: &'a maven::MavenProject) -> Vec<&'a maven::MavenProject> {
    maven::reactor_projects(m, top)
}

/// A step running Maven, its output parsed as Maven's.
pub(crate) fn maven_build_step(program: &str, args: &[&str], cwd: &Path) -> BuildStep {
    BuildStep::new(program, args, cwd, Format::Maven)
}

pub(crate) fn gradle_build_step(program: &str, args: &[&str], cwd: &Path) -> BuildStep {
    BuildStep::new(program, args, cwd, Format::Gradle)
}

/// The linked reactor root building the project at `module` (project-relative).
pub(crate) fn maven_reactor_dir<'a>(m: &'a maven::MavenModel, module: &str) -> Option<&'a maven::MavenProject> {
    maven_reactor(m, module)
}

/// The projects of the reactor `top`.
pub(crate) fn reactor_projects_of<'a>(
    m: &'a maven::MavenModel,
    top: &'a maven::MavenProject,
) -> Vec<&'a maven::MavenProject> {
    reactor_projects(m, top)
}

fn maven_reactor<'a>(m: &'a maven::MavenModel, module: &str) -> Option<&'a maven::MavenProject> {
    maven::reactor_for_dir(m, module)
}

/// Launch module first, followed by its upstream modules in the same Maven reactor.
/// External artifacts and unrelated linked reactors are never rebuilt for this launch.
fn maven_launch_projects<'a>(
    root: &Path,
    m: &'a maven::MavenModel,
    module: &Path,
    test: bool,
) -> Vec<&'a maven::MavenProject> {
    maven_upstream_projects(root, m, module, test, false).into_iter().map(|(project, _, _)| project).collect()
}

/// [`maven_launch_projects`] paired with whether each module's test sources are compiled for this launch.
fn maven_launch_projects_with_tests<'a>(
    root: &Path,
    m: &'a maven::MavenModel,
    module: &Path,
    test: bool,
) -> Vec<(&'a maven::MavenProject, bool)> {
    maven_upstream_projects(root, m, module, test, false)
        .into_iter()
        .map(|(project, _, needs_tests)| (project, needs_tests))
        .collect()
}

/// The upstream reactor modules whose classes a launch's classpath carries, using Maven
/// runtime scope for production launches.
/// Maven's runtime classpath leaves `provided` out — the container supplies those — while a
/// `provided` reactor module is still built by `-am` for the app to compile against, so
/// handing its `target/classes` to the launched JVM loads classes the app must not see.
fn maven_classpath_projects<'a>(
    root: &Path,
    m: &'a maven::MavenModel,
    module: &Path,
    test: bool,
) -> Vec<&'a maven::MavenProject> {
    // Maven's test classpath, like javac's compile classpath, does include `provided`.
    maven_class_projects(root, m, module, test, !test)
}

/// Of [`maven_upstream_projects`], those whose classes are on the classpath. A jar another
/// classifier selects holds only what the module packs into it, so Maven's resolved classpath
/// supplies that jar and the module's whole output stays off (#12209).
fn maven_class_projects<'a>(
    root: &Path,
    m: &'a maven::MavenModel,
    module: &Path,
    test: bool,
    runtime_only: bool,
) -> Vec<&'a maven::MavenProject> {
    maven_upstream_projects(root, m, module, test, runtime_only)
        .into_iter()
        .filter_map(|(project, classes, _)| classes.then_some(project))
        .collect()
}

fn is_test_jar_dependency(dep: &maven::MavenDependency) -> bool {
    matches!(
        (dep.kind.as_str(), dep.classifier.as_deref()),
        ("test-jar", None | Some("tests")) | ("jar" | "", Some("tests"))
    )
}

/// The launch module and its upstream modules in the same reactor, whether a dependency
/// asks for each one's own classes rather than only for a jar with another classifier, and
/// whether this launch compiles its test sources.
fn maven_upstream_projects<'a>(
    root: &Path,
    m: &'a maven::MavenModel,
    module: &Path,
    test: bool,
    runtime_only: bool,
) -> Vec<(&'a maven::MavenProject, bool, bool)> {
    let rel = rel_str(root, module);
    let Some(top) = maven_reactor(m, &rel) else { return Vec::new() };
    let reactor = reactor_projects(m, top);
    let Some(start) = reactor.iter().find(|p| p.dir == rel) else { return Vec::new() };
    let dependency_key =
        |dep: &'a maven::MavenDependency| (&dep.group_id, &dep.artifact_id, &dep.kind, &dep.classifier);
    // A direct declaration wins over an occurrence through another reactor module.
    let non_runtime: HashSet<_> = start
        .dependencies
        .iter()
        .filter(|dep| runtime_only && dep.resolved() && matches!(dep.scope.as_str(), "provided" | "test"))
        .map(dependency_key)
        .collect();
    let mut pending: Vec<(&maven::MavenProject, std::collections::BTreeSet<usize>)> =
        vec![(*start, std::collections::BTreeSet::new())];
    // Per visited project, track exclusion sets already explored. A path with a superset of
    // an already-explored exclusion set cannot reach any new edges; a path with fewer
    // exclusions (e.g. a diamond branch without the exclusion) is still explored.
    let mut seen: HashMap<&str, Vec<std::collections::BTreeSet<usize>>> = HashMap::new();
    let mut included = HashSet::new();
    let mut classes = HashSet::from([&start.pom]);
    let mut tests = HashSet::new();
    if test {
        tests.insert(&start.pom);
    }
    let mut projects = Vec::new();
    while let Some((p, active_exclusions)) = pending.pop() {
        let explored = seen.entry(p.pom.as_str()).or_default();
        if explored.iter().any(|prev| prev.is_subset(&active_exclusions)) {
            continue;
        }
        explored.retain(|prev| !active_exclusions.is_subset(prev));
        explored.push(active_exclusions.clone());
        if included.insert(&p.pom) {
            projects.push(p);
        }
        for dep in &p.dependencies {
            if !dep.resolved()
                || dep.scope == "system"
                || (dep.scope == "test" && (!test || p.pom != start.pom))
                || (runtime_only && (dep.scope == "provided" || non_runtime.contains(&dependency_key(dep))))
            {
                continue;
            }
            if let Some((idx, upstream)) = reactor_dependency_indexed(&reactor, dep) {
                if active_exclusions.contains(&idx) {
                    continue;
                }
                if matches!(dep.classifier.as_deref(), None | Some("" | "tests")) || dep.kind == "test-jar" {
                    classes.insert(&upstream.pom);
                }
                if is_test_jar_dependency(dep) {
                    tests.insert(&upstream.pom);
                }
                let mut next_exclusions = active_exclusions.clone();
                if !dep.exclusions.is_empty() {
                    for (r_idx, candidate) in reactor.iter().enumerate() {
                        if dep.exclusions.iter().any(|ex| ex.matches(&candidate.group_id, &candidate.artifact_id)) {
                            next_exclusions.insert(r_idx);
                        }
                    }
                }
                pending.push((upstream, next_exclusions));
            }
        }
    }
    projects.into_iter().map(|p| (p, classes.contains(&p.pom), tests.contains(&p.pom))).collect()
}

fn reactor_dependency<'a>(
    reactor: &[&'a maven::MavenProject],
    dep: &maven::MavenDependency,
) -> Option<&'a maven::MavenProject> {
    reactor_dependency_indexed(reactor, dep).map(|(_, project)| project)
}

fn reactor_dependency_indexed<'a>(
    reactor: &[&'a maven::MavenProject],
    dep: &maven::MavenDependency,
) -> Option<(usize, &'a maven::MavenProject)> {
    reactor.iter().copied().enumerate().find(|(_, u)| {
        u.group_id == dep.group_id
            && u.artifact_id == dep.artifact_id
            && dep.version.as_ref().is_none_or(|v| *v == u.version)
    })
}

/// Plugins can resolve test dependencies of any module built by -am, including upstream
/// modules whose tests do not belong on the launch classpath (#13612).
fn has_reactor_test_jar(root: &Path, model: &BuildModel, module: &Path) -> bool {
    let Some(m) = &model.maven else { return false };
    if !m.projects.iter().flat_map(|p| &p.dependencies).any(is_test_jar_dependency) {
        return false;
    }
    let rel = rel_str(root, module);
    let Some(top) = maven_reactor(m, &rel) else { return false };
    let reactor = reactor_projects(m, top);
    let mut pending: Vec<_> = reactor.iter().copied().filter(|p| top.dir == rel || p.dir == rel).collect();
    let mut seen = HashSet::new();
    while let Some(project) = pending.pop() {
        if !seen.insert(&project.pom) {
            continue;
        }
        for dep in &project.dependencies {
            if !dep.resolved() || dep.scope == "system" {
                continue;
            }
            let Some(upstream) = reactor_dependency(&reactor, dep) else { continue };
            if is_test_jar_dependency(dep) {
                return true;
            }
            pending.push(upstream);
        }
    }
    false
}

/// Whether a module that the reactor `top` depends on looks like one whose classes exist only in
/// the jar the shade plugin makes: it has no sources. The extension knows for sure (#13612).
fn has_shaded_module(root: &Path, m: &maven::MavenModel, top: &maven::MavenProject) -> bool {
    let shaded = |p: &maven::MavenProject| {
        p.packaging == "jar"
            && p.plugins.iter().any(|plugin| plugin.artifact_id == "maven-shade-plugin")
            && !subdir(root, &p.dir).join("src/main/java").exists()
    };
    if !m.projects.iter().any(shaded) {
        return false;
    }
    let reactor = reactor_projects(m, top);
    let mut dependencies = reactor.iter().flat_map(|p| &p.dependencies);
    dependencies.any(|dep| reactor_dependency(&reactor, dep).is_some_and(shaded))
}

/// Before the goals: callers replace the last argument.
fn add_shaded_jars(step: &mut BuildStep) -> IdeResult<()> {
    if !step.args.iter().any(|arg| arg.starts_with(EXTENSIONS)) {
        step.args.extend(own_extensions(step).map(|paths| format!("{EXTENSIONS}{paths}")));
    }
    add_extension(step)?;
    step.args.insert(0, "-Dopenidea.build.shadedJars=true".into());
    Ok(())
}

const WORKSPACE: &str = "-Dopenidea.build.workspace=";

const EXTENSIONS: &str = "-Dmaven.ext.class.path=";

/// The extensions the project or its environment gives Maven with `-Dmaven.ext.class.path`, from the
/// place Maven takes it from: `MAVEN_ARGS`, `.mvn/maven.config`, then the options of its JVM.
fn own_extensions(step: &BuildStep) -> Option<String> {
    let named =
        |text: &str| text.split_whitespace().rev().find_map(|word| word.strip_prefix(EXTENSIONS)).map(str::to_owned);
    let config = MavenConfig::file(&step.cwd);
    let [opts, args] = fingerprint::option_vars(step).map(|v| v.unwrap_or_default().to_string_lossy().into_owned());
    let jvm = || {
        let text = std::fs::read_to_string(config.with_file_name("jvm.config")).unwrap_or_default();
        let base = config.parent()?.parent()?.to_string_lossy();
        Some(named(&text)?.replace("${MAVEN_PROJECTBASEDIR}", &base))
    };
    named(&args)
        .or_else(|| MavenConfig::read(&config).properties.remove("maven.ext.class.path"))
        .or_else(|| named(&opts))
        .or_else(jvm)
}

/// Whether the last run with the file of `step` took a parent POM from it, as the extension notes
/// beside it. What it built isn't reused: Maven takes the installed parent once there is one, in a
/// repository the IDE may not know.
pub(crate) fn used_open_parent(step: &BuildStep) -> bool {
    step.args
        .iter()
        .filter_map(|arg| arg.strip_prefix(WORKSPACE))
        .any(|file| Path::new(&format!("{file}.used")).exists())
}

/// [`used_open_parent`] of the runs of the reactor `top`.
pub(crate) fn reactor_used_open_parent(m: &maven::MavenModel, top: &maven::MavenProject) -> bool {
    let mut step = BuildStep::new("", &[], Path::new(""), Format::Maven);
    offer_local_parents(m, top, &mut step).is_err() || used_open_parent(&step)
}

/// Gives a Maven run of the reactor `top` the parent POMs that its projects declare without a
/// `relativePath` to them ([`maven::MavenProject::local_parents`]): Maven looks for those in the
/// repositories only (Maven 3 even when the parent lists the module). An installed one still wins.
pub(crate) fn offer_local_parents(
    m: &maven::MavenModel,
    top: &maven::MavenProject,
    step: &mut BuildStep,
) -> IdeResult<()> {
    let chains: BTreeSet<_> = reactor_projects(m, top).into_iter().map(|p| &p.local_parents).collect();
    if chains.iter().all(|chain| chain.is_empty()) {
        return Ok(());
    }
    // The linked projects a prepare run resolves already.
    let linked = step.args.iter().find_map(|arg| arg.strip_prefix(WORKSPACE));
    let mut text = linked.map(std::fs::read_to_string).transpose()?.unwrap_or_default();
    for chain in chains {
        // The parent of an installed one is Maven's to find.
        let mut child = "";
        for (coordinates, pom) in chain {
            text.push_str(&format!("{coordinates}\t{}\t\t{child}\n", pom.display()));
            child = coordinates;
        }
    }
    let file = launch_file(text.as_bytes(), "tsv")?;
    step.args.retain(|arg| !arg.starts_with(WORKSPACE));
    if !step.args.iter().any(|arg| arg.starts_with("-Dopenidea.build.output=")) {
        // This option replaces the project's own.
        if !step.args.iter().any(|arg| arg.starts_with(EXTENSIONS)) {
            step.args.extend(own_extensions(step).map(|paths| format!("{EXTENSIONS}{paths}")));
        }
        add_extension(step)?;
    }
    // Before the goals: callers replace the last argument.
    step.args.insert(0, format!("{WORKSPACE}{}", file.display()));
    Ok(())
}

const LAUNCH_TEST_JARS: &str = "-Dopenidea.launch.testJars=true";

/// The same extension as the IDE's Java build, here only to extend the producers' lifecycle.
fn add_test_jar_extension(step: &mut BuildStep) -> IdeResult<()> {
    add_extension(step)?;
    step.args.push(LAUNCH_TEST_JARS.into());
    Ok(())
}

/// A file for Maven with `content`, which another run can be reading.
fn launch_file(content: &[u8], extension: &str) -> IdeResult<PathBuf> {
    use std::io::Write;

    let dir = ide_core::private_temp::dir("maven-launch")?;
    let path = dir.join(format!("{}.{extension}", blake3::hash(content)));
    if std::fs::read(&path).as_deref().ok() != Some(content) {
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        file.write_all(content)?;
        ide_core::replace::persist(file, &path)?;
    }
    Ok(path)
}

fn add_extension(step: &mut BuildStep) -> IdeResult<()> {
    let jar = launch_file(include_bytes!("../../../../java/java-build/openidea-java-build.jar"), "jar")?;
    let named: Vec<String> = step
        .args
        .extract_if(.., |arg| arg.starts_with(EXTENSIONS))
        .map(|arg| arg[EXTENSIONS.len()..].to_owned())
        .collect();
    let mut extensions = vec![jar];
    for path in named.iter().flat_map(std::env::split_paths) {
        if !extensions.contains(&path) {
            extensions.push(path);
        }
    }
    let paths = std::env::join_paths(extensions).map_err(|e| IdeError::invalid(e.to_string()))?;
    step.args.insert(0, format!("{EXTENSIONS}{}", paths.to_string_lossy()));
    Ok(())
}

fn maven_non_java_compilers(project: &maven::MavenProject, has_core_extensions: bool) -> maven::NonJavaCompilers {
    let mut compilers = project.non_java_compilers.unwrap_or_else(maven::NonJavaCompilers::all);
    if has_core_extensions {
        compilers.unknown = true;
    }
    for plugin in &project.plugins {
        compilers.record_plugin(&plugin.group_id, &plugin.artifact_id);
    }
    compilers
}

/// Whether a launch requires the external JVM compiler. Maven includes upstream
/// reactor dependencies; adapter selection remains a separate, module-local decision.
pub fn launch_has_non_java_sources(root: &Path, model: &BuildModel, module: &Path, test: bool) -> bool {
    if let Some(m) = &model.maven {
        let projects = maven_launch_projects_with_tests(root, m, module, test);
        if !projects.is_empty() {
            let has_core_extensions = m.option_files.iter().any(|f| {
                f.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.eq_ignore_ascii_case("extensions.xml"))
            });
            return projects.iter().any(|(p, needs_tests)| {
                let compilers = maven_non_java_compilers(p, has_core_extensions);
                has_non_java_sources_with(&subdir(root, &p.dir), *needs_tests, compilers)
            });
        }
    }
    has_non_java_sources_with(module, test, maven::NonJavaCompilers::all())
}

fn launch_plan(
    root: &Path,
    model: &BuildModel,
    module: &Path,
    test: bool,
    kind: BuildKind,
    cancel: &CancellationToken,
) -> IdeResult<BuildPlan> {
    // A POM the model leaves out doesn't take a module over from the Gradle build that has it.
    let auto_discover_maven = model.maven.is_some() || model.gradle_for_module(root, module).is_none();
    let settings = PlanSettings { cmake: None, auto_discover_maven };
    let mut plan = plan(root, model, kind, Some(module), Some(settings), None, cancel)?;
    // Up to the phase after compiling: goals bound to `process-classes` (bytecode enhancers) are
    // why a module is left to Maven at all.
    if plan.system == BuildSystem::Maven && kind != BuildKind::Artifacts {
        for step in &mut plan.steps {
            if let Some(goal) = step.args.last_mut() {
                *goal = if test { "process-test-classes" } else { "process-classes" }.into();
            }
            if !test && has_reactor_test_jar(root, model, module) {
                add_test_jar_extension(step)?;
            }
        }
    }
    // An application runs without the test classes, so tests that don't compile must not block it.
    if plan.system == BuildSystem::Gradle && !test {
        for step in &mut plan.steps {
            step.args.retain(|arg| arg != "testClasses" && !arg.ends_with(":testClasses"));
        }
    }
    if plan.system == BuildSystem::Sbt && !test {
        for step in &mut plan.steps {
            step.args.retain(|arg| arg != "Test/compile" && !arg.ends_with("/Test/compile"));
        }
    }
    Ok(plan)
}

/// Directory of the linked Maven reactor that builds the launch module at `module`;
/// launches of one reactor can share a build ([`build_for_launches`]).
pub fn launch_reactor(root: &Path, model: &BuildModel, module: &Path) -> Option<String> {
    maven_reactor(model.maven.as_ref()?, &rel_str(root, module)).map(|top| top.dir.clone())
}

/// One Maven step building every module of `modules` (all of one reactor) with what they
/// depend on: `-pl a,b -am`, so their shared upstream modules build once (#3971).
fn merged_launch_plan(
    root: &Path,
    model: &BuildModel,
    modules: &[PathBuf],
    test: bool,
    kind: BuildKind,
    cancel: &CancellationToken,
) -> IdeResult<BuildPlan> {
    let mut plan = launch_plan(root, model, &modules[0], test, kind, cancel)?;
    if plan.system != BuildSystem::Maven || modules.len() == 1 {
        return Ok(plan);
    }
    let mut selection = Vec::new();
    for module in modules {
        let one = launch_plan(root, model, module, test, kind, cancel)?;
        if one.steps.len() != 1 || one.steps[0].cwd != plan.steps[0].cwd {
            return Err(IdeError::invalid("launch modules belong to different Maven reactors"));
        }
        match one.steps[0].args.iter().position(|a| a == "-pl") {
            Some(i) => selection.push(one.steps[0].args[i + 1].clone()),
            // The reactor root itself builds every module.
            None => return Ok(one),
        }
        if one.steps[0].args.iter().any(|arg| arg == LAUNCH_TEST_JARS) {
            plan.steps = one.steps;
        }
    }
    selection.sort();
    selection.dedup();
    let step = &mut plan.steps[0];
    if let Some(i) = step.args.iter().position(|a| a == "-pl") {
        step.args[i + 1] = selection.join(",");
    }
    Ok(plan)
}

#[derive(Debug)]
pub struct LaunchBuild {
    pub class_dirs: Vec<PathBuf>,
    pub failure: Option<String>,
    /// The class files the IDE's Java build wrote; empty when Maven or Gradle compiled.
    pub written_classes: Vec<PathBuf>,
}

/// Compiles the module at `module` with its build system before a JVM launch and
/// returns the class directories it wrote, to put ahead of the jdtls classpath.
/// The build's console, messages and progress stream to `on_event` as it runs.
pub fn build_for_launch(
    root: &Path,
    model: &BuildModel,
    module: &Path,
    test: bool,
    kind: BuildKind,
    cancel: &CancellationToken,
    on_event: &(dyn Fn(BuildEvent) + Sync),
) -> IdeResult<LaunchBuild> {
    let mut built = build_for_launches(root, model, &[module.to_path_buf()], test, kind, cancel, on_event)?;
    Ok(built.pop().unwrap())
}

/// [`build_for_launch`] of several modules of one Maven reactor in a single Maven run:
/// one result per module, in order, sharing the build's failure.
pub fn build_for_launches(
    root: &Path,
    model: &BuildModel,
    modules: &[PathBuf],
    test: bool,
    kind: BuildKind,
    cancel: &CancellationToken,
    on_event: &(dyn Fn(BuildEvent) + Sync),
) -> IdeResult<Vec<LaunchBuild>> {
    let plan = merged_launch_plan(root, model, modules, test, kind, cancel)?;
    let result = run(root, &plan, cancel, on_event)?;
    let failure = launch_failure(&result);
    let class_dirs = |module: &Path| {
        if plan.system == BuildSystem::Maven
            && let Some(m) = &model.maven
        {
            maven_classpath_output_dirs(root, m, module, test).into_iter().filter(|dir| dir.is_dir()).collect()
        } else {
            launch_class_dirs(plan.system, module, test)
        }
    };
    Ok(modules
        .iter()
        .map(|m| LaunchBuild { class_dirs: class_dirs(m), failure: failure.clone(), written_classes: Vec::new() })
        .collect())
}

/// What a failed launch build reports: its first errors. `None` when it succeeded.
pub fn launch_failure(result: &BuildResult) -> Option<String> {
    if result.success {
        return None;
    }
    let errors: Vec<String> = result
        .messages
        .iter()
        .filter(|m| m.severity == Severity::Error)
        .take(5)
        .map(|m| match (&m.path, m.range) {
            (Some(p), Some(r)) => format!("{}:{}: {}", p.display(), r.start.line + 1, m.text),
            _ => m.text.clone(),
        })
        .collect();
    Some(format!("Build failed:\n{}", errors.join("\n")))
}

/// Maven output directories for a launch, including directories that have yet to be created.
pub fn maven_launch_output_dirs(root: &Path, model: &maven::MavenModel, module: &Path, test: bool) -> Vec<PathBuf> {
    output_dirs_of(maven_launch_projects(root, model, module, test), root, module, test)
}

/// Maven output directories on the launch classpath, including directories yet to be created.
/// Runtime classpaths exclude dependencies with `provided` or `test` scope.
pub fn maven_classpath_output_dirs(root: &Path, model: &maven::MavenModel, module: &Path, test: bool) -> Vec<PathBuf> {
    output_dirs_of(maven_classpath_projects(root, model, module, test), root, module, test)
}

fn output_dirs_of(projects: Vec<&maven::MavenProject>, root: &Path, module: &Path, test: bool) -> Vec<PathBuf> {
    projects
        .into_iter()
        .flat_map(|p| {
            let dir = subdir(root, &p.dir);
            maven_output_dirs(&dir, test && dir == module)
        })
        .collect()
}

/// The launch classpath directories that must hold classes after a Maven build: those of
/// the classpath projects with sources in a conventional JVM source root. One that is missing
/// or holds no class was caught mid-rewrite, e.g. cleaned by a concurrent `mvn` (#5404).
pub fn launch_required_class_dirs(root: &Path, model: &BuildModel, module: &Path, test: bool) -> Vec<PathBuf> {
    fn has_sources(dir: &Path, depth: u32) -> bool {
        let Ok(entries) = std::fs::read_dir(dir) else { return false };
        entries.flatten().any(|e| {
            let p = e.path();
            if p.is_dir() {
                depth > 0 && has_sources(&p, depth - 1)
            } else {
                // A package-info.java without annotations compiles to nothing.
                p.file_name() != Some("package-info.java".as_ref())
                    && p.extension().is_some_and(|x| x == "java" || x == "kt" || x == "groovy" || x == "scala")
            }
        })
    }
    let compiles = |dir: &Path, set: &str| {
        ["java", "kotlin", "groovy", "scala"].iter().any(|lang| has_sources(&dir.join("src").join(set).join(lang), 32))
    };
    let Some(m) = &model.maven else { return Vec::new() };
    let mut dirs = Vec::new();
    for p in maven_classpath_projects(root, m, module, test) {
        let dir = subdir(root, &p.dir);
        if test && dir == module && compiles(&dir, "test") {
            dirs.push(subdir(&dir, "target/test-classes"));
        }
        if compiles(&dir, "main") {
            dirs.push(subdir(&dir, "target/classes"));
        }
    }
    dirs
}

fn maven_output_dirs(module: &Path, test: bool) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if test {
        dirs.push(subdir(module, "target/test-classes"));
    }
    dirs.push(subdir(module, "target/classes"));
    dirs
}

/// The folders Gradle compiled the classes of a launch into: `built`, the module's own, and those of
/// the other projects on its `class_paths` (and module path), which list a project by a file in its `build` folder:
/// its class folder or its jar.
pub fn gradle_launch_output_dirs(
    root: &Path,
    model: &BuildModel,
    built: Vec<PathBuf>,
    class_paths: &[PathBuf],
) -> Vec<PathBuf> {
    let projects: Vec<PathBuf> = model.gradle.iter().flat_map(|g| &g.projects).map(|p| subdir(root, &p.dir)).collect();
    let mut dirs = built;
    for path in class_paths {
        let project = projects.iter().find(|dir| path.starts_with(dir.join("build")));
        let compiled = project.map(|dir| launch_class_dirs(BuildSystem::Gradle, dir, false)).unwrap_or_default();
        for dir in compiled.into_iter().chain(path.is_dir().then(|| path.clone())) {
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    dirs
}

fn launch_class_dirs(system: BuildSystem, module: &Path, test: bool) -> Vec<PathBuf> {
    let sets: &[&str] = if test { &["test", "main"] } else { &["main"] };
    let dirs: Vec<PathBuf> = match system {
        BuildSystem::Gradle => sets
            .iter()
            .flat_map(|s| {
                ["classes/kotlin", "classes/groovy", "classes/scala", "classes/java", "resources"]
                    .map(|d| subdir(module, &format!("build/{d}/{s}")))
            })
            .collect(),
        BuildSystem::Maven => maven_output_dirs(module, test),
        _ => Vec::new(),
    };
    dirs.into_iter().filter(|d| d.is_dir()).collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn go_module_fallback_respects_exclusions_cancellation_and_explicit_workspaces() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let plan = |cancel: &CancellationToken| {
            go_modules_plan(root, BuildKind::Rebuild, &|dir| dir.ends_with("excluded"), cancel)
        };
        let cancel = CancellationToken::new();
        assert!(plan(&cancel).unwrap().is_none());
        for module in ["services/team/notes/api", "services/excluded/team/service", "vendor/library"] {
            write(root, &format!("{module}/go.mod"), "module example.com/test\n");
        }
        let build = plan(&cancel).unwrap().unwrap();
        assert_eq!(build.steps.len(), 1);
        assert_eq!(build.steps[0].cwd, root.join("services/team/notes/api"));
        assert_eq!(build.steps[0].args, ["build", "-a", "./..."]);
        let stopped = CancellationToken::new();
        stopped.cancel();
        assert_eq!(plan(&stopped).unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
        write(root, "go.work", "go 1.22\nuse ./missing\n");
        assert!(plan(&cancel).unwrap().is_none());
    }

    #[test]
    fn go_workspace_build_commands_compile_members_with_local_dependencies() {
        let Some(go) = ide_core::process::find_executable("go", &ide_core::tool_path::search_path()) else {
            return;
        };
        let tmp = tempfile::tempdir().unwrap();
        let root = &tmp.path().join("workspace");
        write(root, "go.work", "go 1.22\nuse (\n ./app\n ./lib\n ../external\n)\n");
        write(root, "lib/go.mod", "module example.com/lib\ngo 1.22\n");
        write(root, "lib/lib.go", "package lib\nfunc Value() int { return 1 }\n");
        write(root, "app/go.mod", "module example.com/app\ngo 1.22\nrequire example.com/lib v0.0.0\n");
        write(root, "app/main.go", "package main\nimport \"example.com/lib\"\nfunc main(){_ = lib.Value()}\n");
        write(root, "../external/go.mod", "module example.com/external\ngo 1.22\nrequire example.com/lib v0.0.0\n");
        write(root, "../external/main.go", "package main\nimport \"example.com/lib\"\nfunc main(){_ = lib.Value()}\n");
        // std canonicalization also exercises verbatim paths on Windows.
        for root in [root.to_path_buf(), std::fs::canonicalize(root).unwrap()] {
            let plan =
                plan(&root, &BuildModel::default(), BuildKind::Build, None, None, None, &CancellationToken::new())
                    .unwrap();
            for step in plan.steps {
                let result = std::process::Command::new(&go)
                    .args(&step.args)
                    .envs(&step.env)
                    .env("GOPROXY", "off")
                    .current_dir(&step.cwd)
                    .output()
                    .unwrap();
                assert!(result.status.success(), "{step:?}: {}", String::from_utf8_lossy(&result.stderr));
            }
        }
    }

    #[test]
    fn go_workspace_builds_every_use_module() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("workspace");
        write(&root, "go.work", "go 1.22\nuse (\n  ./api\n  \"./lib with spaces\"\n  ../shared\n)\n");
        for module in ["api", "lib with spaces", "../shared"] {
            write(&root.join(module), "go.mod", "module example.com/p\ngo 1.22\n");
        }
        // Cover native paths, Windows verbatim paths and non-normalized module paths.
        let canonical = std::fs::canonicalize(&root).unwrap();
        for root in [&root, &canonical, &canonical.join("..").join("workspace")] {
            for kind in [BuildKind::Build, BuildKind::Rebuild, BuildKind::Artifacts] {
                let p = plan(root, &BuildModel::default(), kind, None, None, None, &CancellationToken::new()).unwrap();
                assert_eq!(p.system, BuildSystem::Go);
                assert_eq!(p.steps.len(), 3);
                for (step, module) in p.steps.iter().zip(["api", "lib with spaces", "../shared"]) {
                    assert_eq!(step.cwd, ide_core::canonicalize(root.join(module)).unwrap());
                    assert_eq!(
                        step.env["GOWORK"],
                        ide_core::canonicalize(root.join("go.work")).unwrap().to_string_lossy()
                    );
                    let expected =
                        if kind == BuildKind::Rebuild { vec!["build", "-a", "./..."] } else { vec!["build", "./..."] };
                    assert_eq!(step.args, expected);
                }
            }
        }
        let member = plan(
            &root,
            &BuildModel::default(),
            BuildKind::Build,
            Some(&root.join("api/pkg/a.go")),
            None,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(member.steps.len(), 1);
        assert_eq!(member.steps[0].cwd, root.join("api"));
        assert_eq!(member.steps[0].args, ["build", "./pkg/..."]);
        write(&root, "go.work", "use ./missing\n");
        assert!(
            plan(&root, &BuildModel::default(), BuildKind::Build, None, None, None, &CancellationToken::new())
                .unwrap_err()
                .to_string()
                .contains("go.mod")
        );
        write(&root, "go.work", "go 1.22\n");
        assert!(
            plan(&root, &BuildModel::default(), BuildKind::Build, None, None, None, &CancellationToken::new()).is_err()
        );
    }

    #[test]
    fn independent_gradle_builds_keep_their_launchers_and_task_paths() {
        let wrapper = if cfg!(windows) { "gradlew.bat" } else { "gradlew" };
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for dir in ["a", "b"] {
            std::fs::create_dir_all(root.join(dir).join("app/src/main/java")).unwrap();
            std::fs::write(root.join(dir).join("settings.gradle"), "include 'app'").unwrap();
            std::fs::write(root.join(dir).join("app/build.gradle"), "plugins { id 'java' }").unwrap();
            std::fs::write(root.join(dir).join(wrapper), "").unwrap();
        }
        let settings = ide_core::settings::GradleSettings {
            linked_projects: Some(vec!["a".into(), "b".into()]),
            ..Default::default()
        };
        let mut model =
            crate::load_linked(root, &root.join("cache"), None, &Default::default(), &settings, &Default::default());
        model.gradle[0].env.insert("JAVA_HOME".into(), "/jdk-a".into());
        model.gradle[1].env.insert("JAVA_HOME".into(), "/jdk-b".into());
        let all =
            super::plan(root, &model, super::BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(all.steps.len(), 2);
        assert_eq!(all.steps[0].cwd, root.join("a"));
        assert_eq!(all.steps[1].cwd, root.join("b"));
        let module = super::plan(
            root,
            &model,
            super::BuildKind::Rebuild,
            Some(&root.join("b/app")),
            None,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(module.steps.len(), 1);
        assert_eq!(module.steps[0].program, root.join("b").join(wrapper).to_string_lossy());
        assert_eq!(module.steps[0].cwd, root.join("b"));
        assert_eq!(module.steps[0].env["JAVA_HOME"], "/jdk-b");
        assert_eq!(module.steps[0].args, ["--console=plain", ":app:clean", ":app:classes", ":app:testClasses"]);
        // A directly linked build owns its module even when another composite reports it too.
        let direct = model.gradle[1].projects[0].clone();
        model.gradle[0].projects.push(direct);
        assert_eq!(model.gradle_for_module(root, &root.join("b")).unwrap().dir, "b");
        let mut nested = model.gradle[1].projects[1].clone();
        nested.path = ":b:app".into();
        model.gradle[0].projects.push(nested);
        let nested = super::plan(
            root,
            &model,
            super::BuildKind::Build,
            Some(&root.join("b/app")),
            None,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(nested.steps[0].program, root.join("b").join(wrapper).to_string_lossy());
        assert_eq!(nested.steps[0].args, ["--console=plain", ":app:classes", ":app:testClasses"]);
        model.gradle.clear();
        assert!(
            super::plan(
                root,
                &model,
                super::BuildKind::Build,
                Some(&root.join("b/app")),
                None,
                None,
                &CancellationToken::new()
            )
            .is_err()
        );
    }

    #[test]
    fn absolute_linked_roots_build_the_project_and_external_source_module() {
        let wrapper = if cfg!(windows) { "gradlew.bat" } else { "gradlew" };
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("workspace");
        let external = base.join("external");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir_all(external.join("app/src/main/java")).unwrap();
        std::fs::write(external.join("settings.gradle"), "include 'app'").unwrap();
        let source = external.join("app/src/main/java/App.java");
        std::fs::write(&source, "class App {}").unwrap();
        std::fs::write(external.join(wrapper), "").unwrap();
        let settings = ide_core::settings::GradleSettings {
            linked_projects: Some(vec![external.to_string_lossy().into_owned()]),
            ..Default::default()
        };
        let mut model =
            crate::load_linked(&root, &base.join("cache"), None, &Default::default(), &settings, &Default::default());
        model.gradle[0].env.insert("JAVA_HOME".into(), "/external-jdk".into());
        let all =
            super::plan(&root, &model, super::BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(all.steps[0].cwd, external);
        // Linked roots are saved with forward slashes, so on Windows the program mixes separators.
        assert_eq!(std::path::Path::new(&all.steps[0].program), external.join(wrapper));
        let module =
            super::plan(&root, &model, super::BuildKind::Rebuild, Some(&source), None, None, &CancellationToken::new())
                .unwrap();
        assert_eq!(module.steps[0].cwd, external);
        assert_eq!(module.steps[0].env["JAVA_HOME"], "/external-jdk");
        assert_eq!(module.steps[0].args, ["--console=plain", ":app:clean", ":app:classes", ":app:testClasses"]);
        let other = base.join("unlinked");
        std::fs::create_dir(&other).unwrap();
        std::fs::write(other.join("build.gradle"), "").unwrap();
        assert!(
            super::plan(&root, &model, super::BuildKind::Build, Some(&other), None, None, &CancellationToken::new())
                .is_err()
        );
    }
    use super::*;

    #[test]
    fn xcodebuild_messages_once_per_build() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("Warn.swift");
        std::fs::write(&file, "func f() -> Int {\n    var count = 1\n    return count\n}\n").unwrap();
        let mut x = OutputMessages::xcodebuild(tmp.path(), tmp.path());
        let warning = format!("{}:2:9: warning: variable 'count' was never mutated", file.display());
        let mut out = Vec::new();
        // One copy per architecture, then the linker's per-architecture lists.
        for line in [
            warning.as_str(),
            "SwiftCompile normal arm64 Compiling\\ Warn.swift",
            warning.as_str(),
            "Undefined symbols for architecture x86_64:",
            "  \"_sym\", referenced from:",
            "ld: symbol(s) not found for architecture x86_64",
            "Undefined symbols for architecture arm64:",
            "  \"_sym\", referenced from:",
        ] {
            out.extend(x.feed(false, line));
        }
        out.extend(x.finish());
        assert_eq!(out.len(), 2, "{out:?}");
        assert_eq!(out[0].path.clone().map(PathBuf::from), Some(file));
        // `count`, 0-based, underlined.
        assert_eq!(out[0].range, Some(Range::new(Pos::new(1, 8), Pos::new(1, 13))));
        assert_eq!(
            (out[1].path.is_none(), out[1].text.as_str()),
            (true, "Undefined symbols\n\"_sym\", referenced from:")
        );
    }

    #[test]
    fn xcodebuild_messages_stop_at_the_build_result() {
        let tmp = tempfile::tempdir().unwrap();
        let mut x = OutputMessages::xcodebuild(tmp.path(), tmp.path());
        let mut out = Vec::new();
        // An Xcode run configuration's output: the build, then the app's own console.
        for line in [
            "/p/Demo/Demo.xcodeproj: Demo: ld: warning: Could not find or use auto-linked framework 'UIUtilities'",
            "** BUILD SUCCEEDED **",
            "error: request failed",
            "warning: low memory",
            "Demo/ContentView.swift:12: Fatal error: Unexpectedly found nil while unwrapping an Optional value",
        ] {
            out.extend(x.feed(false, line));
        }
        out.extend(x.finish());
        let texts: Vec<_> = out.iter().map(|m| m.text.as_str()).collect();
        assert_eq!(texts, ["Could not find or use auto-linked framework 'UIUtilities'"]);
    }

    #[cfg(unix)]
    #[test]
    fn xcodebuild_paths_through_a_symlink_map_to_the_project() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap().join("Demo");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("A.swift"), "let x = y\n").unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&root, &link).unwrap();
        let mut x = OutputMessages::xcodebuild(&root, &root);
        x.feed(false, &format!("{}/A.swift:1:9: error: cannot find 'y' in scope", link.display()));
        let out = x.finish();
        assert_eq!(out[0].path.clone().map(PathBuf::from), Some(root.join("A.swift")));
    }

    /// Launch outputs use the platform separator throughout, so they compare equal to
    /// the same directories as JDT LS reports them.
    #[test]
    fn launch_dirs_use_one_separator() {
        let root = tempfile::tempdir().unwrap();
        let module = subdir(root.path(), "parent/app");
        for dir in ["target/classes", "target/test-classes", "build/classes/java/main", "build/resources/test"] {
            std::fs::create_dir_all(subdir(&module, dir)).unwrap();
        }
        let foreign = if std::path::MAIN_SEPARATOR == '\\' { '/' } else { '\\' };
        let dirs = [
            launch_class_dirs(BuildSystem::Maven, &module, true),
            launch_class_dirs(BuildSystem::Gradle, &module, true),
        ]
        .concat();
        assert_eq!(dirs.len(), 4, "{dirs:?}");
        for dir in &dirs {
            let suffix = dir.strip_prefix(root.path()).unwrap().to_string_lossy().into_owned();
            assert!(!suffix.contains(foreign), "{suffix}");
        }
        assert_eq!(subdir(root.path(), ""), root.path());
        assert_eq!(subdir(root.path(), "a//b/"), root.path().join("a").join("b"));
    }

    fn write(root: &Path, rel: &str, text: &str) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    #[test]
    fn sbt_build_module_scopes_tasks_and_uses_the_build_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "build.sbt", "lazy val core = project\n");
        write(root, "core/src/main/scala/Main.scala", "object Main");
        let model = BuildModel { sbt: crate::sbt::load(root), ..BuildModel::default() };
        for (kind, tasks) in [
            (BuildKind::Build, vec!["core/compile", "core/Test/compile"]),
            (BuildKind::Rebuild, vec!["core/clean", "core/compile", "core/Test/compile"]),
            (BuildKind::Artifacts, vec!["core/package"]),
        ] {
            let plan = plan(
                root,
                &model,
                kind,
                Some(&root.join("core/src/main/scala/Main.scala")),
                None,
                None,
                &CancellationToken::new(),
            )
            .unwrap();
            assert_eq!(plan.system, BuildSystem::Sbt);
            assert_eq!(plan.steps.len(), 1);
            assert_eq!(plan.steps[0].cwd, root);
            assert_eq!(&plan.steps[0].args[2..], tasks);
        }
    }

    #[test]
    fn sbt_build_module_handles_custom_project_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "build.sbt", "lazy val api = (project in file(\"modules/web\"))\n");
        write(root, "modules/web/src/main/scala/Main.scala", "object Main");
        let model = BuildModel { sbt: crate::sbt::load(root), ..BuildModel::default() };
        let result = plan(
            root,
            &model,
            BuildKind::Build,
            Some(&root.join("modules/web/src/main/scala/Main.scala")),
            None,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(result.steps[0].cwd, root);
        assert_eq!(result.steps[0].args, ["-batch", "-Dsbt.color=false", "api/compile", "api/Test/compile"]);
    }

    #[test]
    fn sbt_workspace_builds_nested_builds_and_scopes_their_modules() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "services/api/build.sbt", "lazy val core = project\n");
        write(root, "services/api/core/src/main/scala/Main.scala", "object Main");
        write(root, "services/web/build.sbt", "name := \"web\"\n");
        let mut model = BuildModel { sbt: crate::sbt::load(root), ..BuildModel::default() };
        assert_eq!(model.sbt.len(), 2);
        for build in &mut model.sbt {
            build.command = format!("launcher-{}", build.dir.rsplit('/').next().unwrap());
        }
        let workspace_plan = plan(root, &model, BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(workspace_plan.system, BuildSystem::Sbt);
        assert_eq!(workspace_plan.steps.len(), 2);
        for build in &model.sbt {
            let step = workspace_plan.steps.iter().find(|s| s.cwd == root.join(&build.dir)).unwrap();
            assert_eq!(step.program, build.command);
            assert_eq!(step.args, ["-batch", "-Dsbt.color=false", "compile", "Test/compile"]);
        }

        let plan = plan(
            root,
            &model,
            BuildKind::Build,
            Some(&root.join("services/api/core/src/main/scala/Main.scala")),
            None,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(plan.steps.len(), 1);
        assert_eq!(plan.steps[0].cwd, root.join("services/api"));
        assert_eq!(plan.steps[0].program, "launcher-api");
        assert_eq!(plan.steps[0].args, ["-batch", "-Dsbt.color=false", "core/compile", "core/Test/compile"]);
    }

    #[test]
    fn sbt_workspace_builds_alongside_other_discovered_builds() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "api/build.sbt", "name := \"api\"\n");
        write(root, "service/pom.xml", "<project><artifactId>service</artifactId></project>");
        let model = crate::load(root, &root.join("cache"), None);
        let plan = plan(root, &model, BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(plan.steps.len(), 2);
        let sbt = plan.steps.iter().find(|s| s.cwd == root.join("api")).unwrap();
        assert_eq!(sbt.program, "sbt");
        assert_eq!(sbt.args, ["-batch", "-Dsbt.color=false", "compile", "Test/compile"]);
        let maven = &model.maven.as_ref().unwrap().projects[0];
        assert!(plan.steps.iter().any(|s| s.cwd == root.join("service") && s.program == maven.command));
    }

    #[test]
    fn sbt_root_build_works_without_a_loaded_model() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "build.sbt", "name := \"api\"\n");
        let plan =
            plan(root, &BuildModel::default(), BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(plan.system, BuildSystem::Sbt);
        assert_eq!(plan.steps[0].cwd, root);
        assert_eq!(plan.steps[0].program, "sbt");
        assert_eq!(plan.steps[0].args, ["-batch", "-Dsbt.color=false", "compile", "Test/compile"]);
    }

    #[test]
    fn maven_compile_steps_skip_jacoco_but_artifacts_do_not() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("demo");
        write(&root, "pom.xml", "<project><artifactId>demo</artifactId></project>");
        let model = crate::load(&root, &tmp.path().join("cache"), None);
        for (kind, expected) in [(BuildKind::Build, true), (BuildKind::Rebuild, true), (BuildKind::Artifacts, false)] {
            let plan = plan(&root, &model, kind, None, None, None, &CancellationToken::new()).unwrap();
            assert_eq!(
                plan.steps[0].args.iter().any(|arg| arg == "-Djacoco.skip=true"),
                expected,
                "{kind:?}: {plan:?}"
            );
        }
    }

    #[test]
    fn build_project_selects_each_linked_pom_in_the_same_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "pom.xml", "<project><artifactId>default</artifactId></project>");
        write(root, "pom-xc.xml", "<project><artifactId>alternate</artifactId></project>");
        let model = BuildModel {
            maven: Some(maven::load_linked(
                root,
                &ide_core::settings::MavenSettings { linked_projects: vec!["pom-xc.xml".into()], ..Default::default() },
            )),
            ..Default::default()
        };
        let cache = root.join("cache");
        let mut narrowing = Narrowing { cache: &cache, unchanged: HashSet::new(), left_only: false };
        let cancel = CancellationToken::new();
        let steps = plan(root, &model, BuildKind::Build, None, None, Some(&mut narrowing), &cancel).unwrap().steps;
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].cwd, steps[1].cwd);
        assert!(!steps[0].args.iter().any(|arg| arg == "-f"));
        assert!(steps[1].args.windows(2).any(|args| args == ["-f", "pom-xc.xml"]));

        modules::record_module_build(&cache, root, &model, std::time::SystemTime::now(), &cancel);
        let steps = plan(root, &model, BuildKind::Build, None, None, Some(&mut narrowing), &cancel).unwrap().steps;
        assert!(steps.is_empty());

        write(root, "pom-xc.xml", "<project><artifactId>changed</artifactId></project>");
        let steps = plan(root, &model, BuildKind::Build, None, None, Some(&mut narrowing), &cancel).unwrap().steps;
        assert_eq!(steps.len(), 1);
        assert!(steps[0].args.windows(2).any(|args| args == ["-f", "pom-xc.xml"]));
    }

    fn slashes(path: &Path) -> String {
        path.to_string_lossy().replace('\\', "/")
    }

    /// The POMs the plan of the reactor at `dir` gives Maven besides the repositories.
    fn offered(root: &Path, dir: &str) -> Vec<String> {
        let maven = Some(maven::load_with_repo(root, None));
        let model = BuildModel { maven, ..Default::default() };
        let module = root.join(dir);
        let plan = plan(root, &model, BuildKind::Build, Some(&module), None, None, &CancellationToken::new()).unwrap();
        let [step] = plan.steps.as_slice() else { panic!("{:?}", plan.steps) };
        assert_eq!(step.args.last().unwrap(), "test-compile");
        offered_poms(root, step)
    }

    fn offered_poms(root: &Path, step: &BuildStep) -> Vec<String> {
        let file = step.args.iter().find_map(|a| a.strip_prefix(WORKSPACE));
        assert_eq!(file.is_some(), step.args.iter().any(|a| a.starts_with("-Dmaven.ext.class.path=")));
        let text = file.map(|f| std::fs::read_to_string(f).unwrap()).unwrap_or_default();
        text.lines().map(|l| l.replace(&*root.to_string_lossy(), "").replace(['\t', '\\'], "/")).collect()
    }

    fn pom(parent: &str, id: &str, version: &str, rest: &str) -> String {
        let parent = match parent.split_once(':') {
            Some((id, version)) => format!(
                "<parent><groupId>g</groupId><artifactId>{id}</artifactId><version>{version}</version><relativePath/></parent>"
            ),
            None => String::new(),
        };
        format!(
            "<project>{parent}<groupId>g</groupId><artifactId>{id}</artifactId><version>{version}</version><packaging>pom</packaging>{rest}</project>"
        )
    }

    #[test]
    fn maven_gets_the_local_parent_poms_it_does_not_look_for() {
        let modules = "<modules><module>child</module></modules>";
        let child = pom("parent:1", "child", "1", "");
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();

        // Beside it, found after it, with and without the element.
        let beside = base.join("beside");
        let release = "<properties><maven.compiler.release>17</maven.compiler.release></properties>";
        write(&beside, "z-parent/pom.xml", &pom("", "parent", "1", release));
        for child in [&child, &child.replace("<relativePath/>", "")] {
            write(&beside, "child/pom.xml", child);
            assert_eq!(offered(&beside, "child"), ["g:parent:1//z-parent/pom.xml//"]);
            assert!(offered(&beside, "z-parent").is_empty());
        }
        let release = |root: &Path| {
            let model = maven::load_with_repo(root, None);
            model.projects.iter().find(|p| p.dir == "child").unwrap().java_version
        };
        assert_eq!(release(&beside), Some(17));
        // The model reads what Maven does, not the other version at `relativePath`.
        let listed = "<modules><module>child</module><module>z-parent</module></modules>";
        write(&beside, "pom.xml", &pom("", "parent", "2", listed));
        write(&beside, "child/pom.xml", &child.replace("<relativePath/>", ""));
        assert_eq!(offered(&beside, "child"), ["g:parent:1//z-parent/pom.xml//"]);
        assert_eq!(release(&beside), Some(17));

        // Listing it as a module.
        let above = base.join("above");
        write(&above, "pom.xml", &pom("", "parent", "1", modules));
        write(&above, "child/pom.xml", &child);
        assert_eq!(offered(&above, "child"), ["g:parent:1//pom.xml//"]);
        // Only the module is open.
        assert_eq!(offered(&above.join("child"), ""), [format!("g:parent:1/{}/pom.xml//", slashes(&above))]);

        // Another version, a parent that is nowhere here, and one that Maven finds.
        for child in [
            child.replacen("<version>1<", "<version>2<", 1),
            child.replacen("<artifactId>parent<", "<artifactId>spring-boot-starter-parent<", 1),
            child.replace("<relativePath/>", ""),
        ] {
            write(&above, "child/pom.xml", &child);
            assert!(offered(&above, "child").is_empty(), "{child}");
        }
    }

    #[test]
    fn maven_gets_every_level_of_local_parents() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        write(&root, "app/pom.xml", &pom("mid:1", "app", "1", ""));
        write(&root, "mid/pom.xml", &pom("top:1", "mid", "1", ""));
        write(&root, "top/pom.xml", &pom("", "top", "1", ""));
        assert_eq!(offered(&root, "app"), ["g:mid:1//mid/pom.xml//", "g:top:1//top/pom.xml//g:mid:1"]);
        // Maven 4 doesn't follow the `relativePath` of a parent it gets this way.
        let relative =
            |parent: &str, name: &str, version: &str| pom(parent, name, version, "").replace("<relativePath/>", "");
        let modules = "<modules><module>base</module></modules>";
        write(&root, "service/pom.xml", &pom("base:1", "service", "1", ""));
        write(&root, "top/pom.xml", &pom("", "top", "1", modules));
        write(&root, "top/base/pom.xml", &relative("top:1", "base", "1"));
        let base = "g:base:1//top/base/pom.xml//".to_owned();
        let both = [base.clone(), "g:top:1//top/pom.xml//g:base:1".to_owned()];
        assert_eq!(offered(&root, "service"), both);
        // Not the one that it names with another version, nor one that leads back.
        write(&root, "top/base/pom.xml", &relative("top:2", "base", "1"));
        assert_eq!(offered(&root, "service"), [base]);
        write(&root, "top/pom.xml", &pom("base:1", "top", "1", modules));
        write(&root, "top/base/pom.xml", &relative("top:1", "base", "1"));
        assert_eq!(offered(&root, "service"), both);
        write(&root, "top/pom.xml", &pom("", "top", "1", ""));
        // Only the module is open.
        write(&root, "top/app/pom.xml", &pom("top:1", "app", "1", ""));
        assert_eq!(offered(&root.join("top/app"), ""), [format!("g:top:1/{}/top/pom.xml//", slashes(&root))]);
    }

    #[test]
    fn maven_gets_no_pom_it_does_not_take_as_a_parent() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let revision = "<properties><revision>1</revision></properties>";
        write(&root, "app/pom.xml", &pom("parent:1", "app", "1", ""));
        for parent in [
            pom("", "parent", "1", "").replace("<packaging>pom<", "<packaging>jar<"),
            pom("", "parent", "${revision}", revision),
        ] {
            write(&root, "parent/pom.xml", &parent);
            assert!(offered(&root, "app").is_empty(), "{parent}");
        }
        write(&root, "parent/pom.xml", &pom("", "parent", "1", ""));
        assert_eq!(offered(&root, "app"), ["g:parent:1//parent/pom.xml//"]);
        write(&root, "app/pom.xml", &pom("parent:${revision}", "app", "1", revision));
        assert!(offered(&root, "app").is_empty());
        // Two copies: nothing says which one is meant.
        write(&root, "app/pom.xml", &pom("parent:1", "app", "1", ""));
        write(&root, "copy/pom.xml", &pom("", "parent", "1", ""));
        assert!(offered(&root, "app").is_empty());
    }

    #[test]
    fn maven_gets_local_parents_above_and_inside_the_project() {
        let tmp = tempfile::tempdir().unwrap();
        let above = ide_core::canonicalize(tmp.path()).unwrap();
        let root = above.join("project");
        write(&above, "pom.xml", &pom("top:1", "mid", "1", ""));
        write(&root, "app/pom.xml", &pom("mid:1", "app", "1", ""));
        write(&root, "top/pom.xml", &pom("", "top", "1", ""));
        let mid = format!("g:mid:1/{}/pom.xml//", slashes(&above));
        assert_eq!(offered(&root, "app"), [mid, "g:top:1//top/pom.xml//g:mid:1".to_owned()]);
    }

    /// A folder that only groups projects has no POM.
    #[test]
    fn maven_gets_the_nearest_parent_with_the_coordinates_from_above_the_project() {
        let tmp = tempfile::tempdir().unwrap();
        let above = ide_core::canonicalize(tmp.path()).unwrap();
        let root = above.join("ws/services/app");
        write(&root, "pom.xml", &pom("parent:1", "app", "1", ""));
        write(&above, "ws/pom.xml", &pom("", "parent", "2", ""));
        assert!(offered(&root, "").is_empty());
        write(&above, "pom.xml", &pom("", "parent", "1", ""));
        assert_eq!(offered(&root, ""), [format!("g:parent:1/{}/pom.xml//", slashes(&above))]);
    }

    /// A linked project outside the folder lists the POM above it, and the user unlinked that one.
    #[test]
    fn maven_gets_no_unlinked_parent_from_above_the_project() {
        let release = "<properties><maven.compiler.release>17</maven.compiler.release></properties>";
        let tmp = tempfile::tempdir().unwrap();
        let above = ide_core::canonicalize(tmp.path()).unwrap();
        let root = above.join("project");
        write(&above, "pom.xml", &pom("", "parent", "1", release));
        write(&root, "pom.xml", &pom("parent:1", "app", "1", ""));
        write(&root, "all/pom.xml", &pom("", "all", "1", "<modules><module>../..</module></modules>"));
        for (unlinked, version) in [(vec![], Some(17)), (vec![slashes(&above.join("pom.xml"))], None)] {
            let settings = ide_core::settings::MavenSettings {
                linked_projects: vec!["all/pom.xml".into()],
                unlinked_projects: unlinked,
                ..Default::default()
            };
            let m = crate::load_declared_maven(
                &root,
                &root.join(".cache"),
                Some(root.join(".repo")),
                &settings,
                None,
                &Default::default(),
                |_| false,
            )
            .unwrap();
            let app = m.projects.iter().find(|p| p.artifact_id == "app").unwrap();
            assert_eq!((app.java_version, app.local_parents.is_empty()), (version, version.is_none()));
        }
    }

    /// Maven takes one `maven.ext.class.path`: the one that loads the IDE's extension also names the project's.
    #[test]
    fn the_extensions_of_the_project_stay_when_maven_gets_a_parent_pom() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        write(&root, "app/pom.xml", &pom("parent:1", "app", "1", ""));
        write(&root, "parent/pom.xml", &pom("", "parent", "1", ""));
        let own = |name: &str| root.join(name).display().to_string();
        let option = |name: &str| format!("{EXTENSIONS}{}", own(name));
        let extensions = |env: &[(&str, String)]| {
            let mut m = maven::load_with_repo(&root, None);
            for p in &mut m.projects {
                p.env = ["MAVEN_OPTS", "MAVEN_ARGS"].map(|name| (name.to_owned(), String::new())).into();
                p.env.extend(env.iter().map(|(name, value)| ((*name).to_owned(), value.clone())));
            }
            let model = BuildModel { maven: Some(m), ..Default::default() };
            let app = root.join("app");
            let plan =
                plan(&root, &model, BuildKind::Build, Some(&app), None, None, &CancellationToken::new()).unwrap();
            let named: Vec<&str> = plan.steps[0].args.iter().filter_map(|arg| arg.strip_prefix(EXTENSIONS)).collect();
            let [paths] = named.as_slice() else { panic!("{named:?}") };
            std::env::split_paths(paths).skip(1).map(|p| p.display().to_string()).collect::<Vec<_>>()
        };
        assert!(extensions(&[]).is_empty());
        assert_eq!(extensions(&[("MAVEN_OPTS", format!("-Xmx1g {}", option("opts.jar")))]), [own("opts.jar")]);
        write(&root, ".mvn/jvm.config", &format!("-Xmx1g\n{EXTENSIONS}${{MAVEN_PROJECTBASEDIR}}/jvm.jar\n"));
        assert_eq!(extensions(&[]), [format!("{}/jvm.jar", root.display())]);
        write(&root, ".mvn/maven.config", &option("config.jar"));
        assert_eq!(extensions(&[]), [own("config.jar")]);
        assert_eq!(extensions(&[("MAVEN_ARGS", option("args.jar"))]), [own("args.jar")]);
    }

    /// Maven also takes `\` as a separator.
    #[test]
    fn the_model_reads_the_parent_at_a_relative_path_written_on_windows() {
        let release = |v: u32| format!("<properties><maven.compiler.release>{v}</maven.compiler.release></properties>");
        let tmp = tempfile::tempdir().unwrap();
        let above = ide_core::canonicalize(tmp.path()).unwrap();
        let root = above.join("project");
        write(&above, "actual/pom.xml", &pom("", "parent", "1", &release(17)));
        write(&root, "copy/pom.xml", &pom("", "parent", "1", &release(11)));
        let app = pom("parent:1", "app", "1", "");
        let app = app.replace("<relativePath/>", r"<relativePath>..\..\actual\pom.xml</relativePath>");
        write(&root, "app/pom.xml", &app);
        let m = maven::load_with_repo(&root, None);
        assert_eq!(m.projects.iter().find(|p| p.artifact_id == "app").unwrap().java_version, Some(17));
        assert!(offered(&root, "app").is_empty());
    }

    #[test]
    fn maven_gets_the_parent_poms_of_the_project_it_builds() {
        let release = "<properties><maven.compiler.release>17</maven.compiler.release></properties>";
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        // Another POM of the folder, run with `-f`.
        write(&root, "app/pom.xml", &pom("", "app", "1", ""));
        write(&root, "app/pom-xc.xml", &pom("other:1", "app-xc", "1", ""));
        write(&root, "other/pom.xml", &pom("", "other", "1", release));
        let load = |unlinked: &[&str]| {
            let settings = ide_core::settings::MavenSettings {
                linked_projects: vec!["app/pom-xc.xml".into()],
                unlinked_projects: unlinked.iter().map(|pom| (*pom).to_owned()).collect(),
                ..Default::default()
            };
            let (cache, repo) = (root.join(".cache"), Some(root.join(".repo")));
            crate::load_declared_maven(&root, &cache, repo, &settings, None, &Default::default(), |_| false).unwrap()
        };
        let steps = |m: &maven::MavenModel| {
            let model = BuildModel { maven: Some(m.clone()), ..Default::default() };
            let steps = maven_steps(&root, &model, BuildKind::Build, None, None, &CancellationToken::new()).unwrap();
            let app = steps.into_iter().filter(|s| s.cwd == root.join("app"));
            app.map(|s| (s.args.contains(&"pom-xc.xml".to_owned()), offered_poms(&root, &s)))
                .collect::<BTreeMap<_, _>>()
        };
        let release =
            |m: &maven::MavenModel| m.projects.iter().find(|p| p.artifact_id == "app-xc").unwrap().java_version;
        let m = load(&[]);
        let other = vec!["g:other:1//other/pom.xml//".to_owned()];
        assert_eq!(steps(&m), BTreeMap::from([(false, vec![]), (true, other)]));
        assert_eq!(release(&m), Some(17));

        // A parent the user unlinked.
        let m = load(&["other/pom.xml"]);
        assert_eq!(steps(&m), BTreeMap::from([(false, vec![]), (true, vec![])]));
        assert_eq!(release(&m), None);
        assert!(!maven::build_files(&root, &m).contains(&root.join("other/pom.xml")));
    }

    #[test]
    fn plans_per_build_system() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("demo");
        write(
            &root,
            "pom.xml",
            "<project><artifactId>demo</artifactId><modules><module>core</module></modules></project>",
        );
        write(&root, "core/pom.xml", "<project><artifactId>core</artifactId></project>");
        write(&root, "core/src/main/java/A.java", "class A {}");
        let model = crate::load(&root, &tmp.path().join("cache"), None);
        let p = plan(&root, &model, BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(p.system, BuildSystem::Maven);
        assert_eq!(p.title, "demo");
        assert_eq!(p.steps.len(), 1);
        assert_eq!(
            p.steps[0].args,
            ["-B", "-Dstyle.color=never", maven::LOCAL_REPO_TRACKING_ARG, "-Djacoco.skip=true", "test-compile"]
        );
        let p = plan(
            &root,
            &model,
            BuildKind::Rebuild,
            Some(&root.join("core/src/main/java/A.java")),
            None,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(
            p.steps[0].args,
            [
                "-B",
                "-Dstyle.color=never",
                maven::LOCAL_REPO_TRACKING_ARG,
                "-Djacoco.skip=true",
                "-pl",
                "core",
                "-am",
                "clean",
                "test-compile"
            ]
        );
        assert_eq!(p.steps[0].cwd, root);
        assert_eq!(p.title, "demo: build module 'core'");

        let g = tmp.path().join("g");
        write(&g, "settings.gradle", "include 'app'");
        write(&g, "app/build.gradle", "apply plugin: 'java'");
        let model = crate::load(&g, &tmp.path().join("cache2"), None);
        let p =
            plan(&g, &model, BuildKind::Build, Some(&g.join("app/src/A.java")), None, None, &CancellationToken::new())
                .unwrap();
        assert_eq!(p.system, BuildSystem::Gradle);
        assert_eq!(p.steps[0].args, ["--console=plain", ":app:classes", ":app:testClasses"]);
        assert_eq!(
            plan(&g, &model, BuildKind::Artifacts, None, None, None, &CancellationToken::new()).unwrap().steps[0].args,
            ["--console=plain", "assemble"]
        );

        let c = tmp.path().join("c");
        write(&c, "Cargo.toml", "[package]\nname='c'");
        let p =
            plan(&c, &BuildModel::default(), BuildKind::Rebuild, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(p.system, BuildSystem::Cargo);
        assert_eq!(p.steps.len(), 2);
        assert_eq!(p.steps[0].args[0], "clean");

        let sbt = tmp.path().join("sbt");
        write(&sbt, "build.sbt", "lazy val core = project");
        let model = BuildModel { sbt: crate::sbt::load(&sbt), ..BuildModel::default() };
        let p = plan(&sbt, &model, BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(p.system, BuildSystem::Sbt);
        assert_eq!(p.steps[0].program, "sbt");
        assert_eq!(p.steps[0].args, ["-batch", "-Dsbt.color=false", "compile", "Test/compile"]);

        let go = tmp.path().join("go");
        write(&go, "go.mod", "module x");
        let p = plan(
            &go,
            &BuildModel::default(),
            BuildKind::Build,
            Some(&go.join("pkg/a/a.go")),
            None,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(p.steps[0].args, ["build", "./pkg/a/..."]);
        assert_eq!(p.steps[0].cwd, go);

        let ts = tmp.path().join("ts");
        write(&ts, "package.json", r#"{"scripts":{"build":"vite build"}}"#);
        write(&ts, "tsconfig.json", "{}");
        write(&ts, "pnpm-lock.yaml", "");
        let p =
            plan(&ts, &BuildModel::default(), BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(p.steps[0].args, ["--noEmit", "--pretty", "false", "-p", "."]);
        let p = plan(&ts, &BuildModel::default(), BuildKind::Artifacts, None, None, None, &CancellationToken::new())
            .unwrap();
        assert_eq!(
            (p.steps[0].program.as_str(), p.steps[0].args.as_slice()),
            ("pnpm", &["run".to_owned(), "build".to_owned()][..])
        );

        // .NET: the solution, else the project; a module build is the file's project. An ASP.NET
        // project's package.json (its front end) doesn't make it a TypeScript build.
        let net = tmp.path().join("net");
        write(&net, "App.sln", "");
        write(&net, "src/Api/Api.csproj", "<Project/>");
        write(&net, "src/Api/package.json", "{}");
        write(&net, "src/Api/Program.cs", "");
        let p =
            plan(&net, &BuildModel::default(), BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(p.system, BuildSystem::Dotnet);
        assert_eq!(p.steps[0].args, ["build", "App.sln", "-nologo", "-clp:NoSummary"]);
        assert_eq!(p.steps[0].env["MSBUILDTERMINALLOGGER"], "off");
        let p = plan(
            &net,
            &BuildModel::default(),
            BuildKind::Rebuild,
            Some(&net.join("src/Api/Program.cs")),
            None,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(p.steps[0].args, ["build", "Api.csproj", "-nologo", "-clp:NoSummary", "--no-incremental"]);
        assert_eq!(p.steps[0].cwd, net.join("src/Api"));
        let p = plan(&net, &BuildModel::default(), BuildKind::Artifacts, None, None, None, &CancellationToken::new())
            .unwrap();
        assert_eq!(p.steps[0].args[0], "publish");
        // A run configuration's project is built even when its folder holds other projects or a
        // solution that sort first (#8179).
        write(&net, "src/Host/Legacy.csproj", "<Project/>");
        write(&net, "src/Host/Main.csproj", "<Project/>");
        write(&net, "src/Host/All.sln", "");
        for name in ["Main.csproj", "All.sln", "Legacy.csproj"] {
            let file = net.join("src/Host").join(name);
            let p = plan(
                &net,
                &BuildModel::default(),
                BuildKind::Build,
                Some(&file),
                None,
                None,
                &CancellationToken::new(),
            )
            .unwrap();
            assert_eq!(p.steps[0].args[1], name);
        }
        let p = plan(
            &net,
            &BuildModel::default(),
            BuildKind::Build,
            Some(&net.join("src/Host/Program.cs")),
            None,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(p.steps[0].args[1], "All.sln");

        let cm = tmp.path().join("cm");
        write(&cm, "CMakeLists.txt", "project(app)");
        let args = |p: &BuildPlan| p.steps.iter().map(|s| s.args.join(" ")).collect::<Vec<_>>();
        let jobs = format!("-j {}", ide_core::build_jobs::default_jobs());
        let p =
            plan(&cm, &BuildModel::default(), BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(p.system, BuildSystem::CMake);
        assert_eq!(
            args(&p),
            [
                "-S . -B build -DCMAKE_BUILD_TYPE=Debug -DCMAKE_EXPORT_COMPILE_COMMANDS=ON".to_owned(),
                format!("--build build --config Debug {jobs}"),
            ],
            "an unconfigured project is configured first"
        );
        write(&cm, "cmake-build-release/CMakeCache.txt", "");
        let p =
            plan(&cm, &BuildModel::default(), BuildKind::Rebuild, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(
            p.steps[0].args,
            ["-S", ".", "-B", "cmake-build-release", "-DCMAKE_EXPORT_COMPILE_COMMANDS=ON"],
            "configured again, as it was, when it has no File API reply"
        );
        assert!(cm.join("cmake-build-release/.cmake/api/v1/query/client-openidea/codemodel-v2").is_file());
        std::fs::create_dir_all(cm.join("cmake-build-release").join(ide_core::cmake_file_api::REPLY)).unwrap();
        let p =
            plan(&cm, &BuildModel::default(), BuildKind::Rebuild, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(
            args(&p),
            [format!("--build cmake-build-release --config Debug --clean-first {jobs}")],
            "a configured directory is reused"
        );
        let profile = CMakeProfile {
            build_type: "Release".into(),
            generator: "Ninja".into(),
            build_args: vec!["-j".into(), "8".into()],
            ..CMakeProfile::default()
        };
        let p = plan(
            &cm,
            &BuildModel::default(),
            BuildKind::Build,
            None,
            Some(PlanSettings { cmake: Some(profile), auto_discover_maven: true }),
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(args(&p), ["--build cmake-build-release --config Release -j 8"]);
        // CLion accepts cache variables in Build options; `cmake --build` fails on them, so a
        // build directory that is configured again gets them, and the build keeps the rest.
        let clion = CMakeProfile {
            build_type: "Release".into(),
            build_dir: "cmake-build-clion".into(),
            build_args: vec!["-DDEBUG=0".into(), "-j".into(), "3".into()],
            ..CMakeProfile::default()
        };
        let p = plan(
            &cm,
            &BuildModel::default(),
            BuildKind::Build,
            None,
            Some(PlanSettings { cmake: Some(clion.clone()), auto_discover_maven: true }),
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(
            args(&p),
            [
                "-S . -B cmake-build-clion -DCMAKE_BUILD_TYPE=Release -DCMAKE_EXPORT_COMPILE_COMMANDS=ON -DDEBUG=0"
                    .to_owned(),
                "--build cmake-build-clion --config Release -j 3".to_owned(),
            ]
        );
        // A configured directory keeps the values its cache holds, so a changed cache variable
        // must configure again: skipping it would build with the old value and say nothing.
        std::fs::create_dir_all(cm.join("cmake-build-clion").join(ide_core::cmake_file_api::REPLY)).unwrap();
        write(&cm, "cmake-build-clion/CMakeCache.txt", "DEBUG:BOOL=0\n");
        let same = plan(
            &cm,
            &BuildModel::default(),
            BuildKind::Build,
            None,
            Some(PlanSettings { cmake: Some(clion.clone()), auto_discover_maven: true }),
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(
            args(&same),
            ["--build cmake-build-clion --config Release -j 3"],
            "the cache already holds the value, so the build reuses the directory"
        );
        let changed = CMakeProfile { build_args: vec!["-DDEBUG=1".into(), "-j".into(), "3".into()], ..clion };
        let p = plan(
            &cm,
            &BuildModel::default(),
            BuildKind::Build,
            None,
            Some(PlanSettings { cmake: Some(changed), auto_discover_maven: true }),
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(
            args(&p)[0],
            "-S . -B cmake-build-clion -DCMAKE_BUILD_TYPE=Release -DCMAKE_EXPORT_COMPILE_COMMANDS=ON -DDEBUG=1",
            "a cache variable the build directory does not hold configures again"
        );
        let p = plan(
            &cm,
            &BuildModel::default(),
            BuildKind::Build,
            None,
            Some(PlanSettings { cmake: Some(CMakeProfile::default()), auto_discover_maven: true }),
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(p.steps[0].args[..4], ["-S", ".", "-B", "cmake-build-debug"]);
        let preset = CMakeProfile {
            build_dir: "out/dev".into(),
            preset: Some(ide_core::settings::CMakePresetRef {
                configure: "dev".into(),
                build: Some("dev-build".into()),
                ..Default::default()
            }),
            ..CMakeProfile::default()
        };
        let p = plan(
            &cm,
            &BuildModel::default(),
            BuildKind::Build,
            None,
            Some(PlanSettings { cmake: Some(preset), auto_discover_maven: true }),
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(
            args(&p),
            [
                "--preset dev -DCMAKE_EXPORT_COMPILE_COMMANDS=ON".to_owned(),
                format!("--build --preset dev-build {jobs}")
            ],
            "a preset profile configures and builds with its presets"
        );

        let siblings = tmp.path().join("siblings");
        write(&siblings, "core/pom.xml", "<project><artifactId>core</artifactId></project>");
        write(&siblings, "system/pom.xml", "<project><artifactId>system</artifactId></project>");
        let model = crate::load(&siblings, &tmp.path().join("cache3"), None);
        let p = plan(&siblings, &model, BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(p.system, BuildSystem::Maven);
        assert_eq!(
            p.steps.iter().map(|s| s.cwd.clone()).collect::<Vec<_>>(),
            [siblings.join("core"), siblings.join("system")]
        );

        let none = tmp.path().join("none");
        std::fs::create_dir_all(&none).unwrap();
        assert!(
            plan(&none, &BuildModel::default(), BuildKind::Build, None, None, None, &CancellationToken::new()).is_err()
        );
    }

    #[test]
    fn columns_become_utf16() {
        assert_eq!(utf16_col(Some("a😀b"), 3, ColUnit::Char), 3);
        assert_eq!(utf16_col(Some("a😀b"), 6, ColUnit::Byte), 3);
        assert_eq!(utf16_col(Some("a😀b"), 4, ColUnit::Utf16), 3);
        assert_eq!(utf16_col(None, 5, ColUnit::Char), 4);
        assert_eq!(utf16_col(Some("ab"), 5, ColUnit::Char), 4);
        assert_eq!(identifier_len("x 😀ab_1 c", 2), 0);
        assert_eq!(identifier_len("x é_1 c", 2), 3);
    }

    #[test]
    fn resolves_a_member_build_s_workspace_relative_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        write(&root, "client/src/main.rs", "fn main() {}\n");
        write(&root, "client/src/lib.rs", "\n");
        write(&root, "src/lib.rs", "\n");
        let map = PathMap { root: root.clone(), canonical: None };
        let member = root.join("client");
        let base = member.to_str();
        // Build Module runs in the member; rustc names its files from the workspace root.
        assert_eq!(map.resolve("client/src/main.rs", &member, base), root.join("client/src/main.rs"));
        // A crate built from its own directory names them from there.
        assert_eq!(map.resolve("src/lib.rs", &member, base), member.join("src/lib.rs"));
    }

    // Uses Unix absolute paths for the canonical root.
    #[cfg(unix)]
    #[test]
    fn resolves_paths_against_cwd_and_canonical_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        write(&root, "src/a.ts", "let é = 1;\nlet x: number = 'a';\n");
        let map = PathMap { root: root.clone(), canonical: Some(PathBuf::from("/canon/p")) };
        assert_eq!(map.resolve("/canon/p/src/a.ts", &root, None), root.join("src/a.ts"));
        assert_eq!(map.resolve("./src/../src/a.ts", &root, None), root.join("src/a.ts"));
        let mut lines = Lines::default();
        let raw = RawMessage {
            severity: Severity::Error,
            text: "bad".into(),
            path: Some("src/a.ts".into()),
            line: Some(2),
            col: Some(5),
            end_line: None,
            end_col: None,
            unit: ColUnit::Utf16,
            code: Some("TS2322".into()),
            base: None,
            origin: None,
        };
        let m = resolve(raw, &root, &map, &mut lines);
        assert_eq!(m.path.as_deref(), Some(root.join("src/a.ts").as_path()));
        assert_eq!(m.range, Some(Range::new(Pos::new(1, 4), Pos::new(1, 5))), "the identifier at the column");
        let d = diagnostics(&[m]);
        assert_eq!(d[&root.join("src/a.ts")][0].source.as_deref(), Some("build"));
    }

    #[cfg(unix)]
    #[test]
    fn nested_step_event_includes_relative_working_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("workspace");
        let sub = root.join("nested/subproj");
        std::fs::create_dir_all(&sub).unwrap();
        let plan = BuildPlan {
            system: BuildSystem::CMake,
            title: "subproj: CMake Configure".into(),
            steps: vec![BuildStep::cmake("true", Vec::new(), sub.clone(), BTreeMap::new())],
        };
        let events = std::sync::Mutex::new(Vec::new());
        let res = run(&root, &plan, &CancellationToken::new(), &|e| events.lock().unwrap().push(e)).unwrap();
        assert!(res.success);
        let step_cmd = events
            .lock()
            .unwrap()
            .iter()
            .find_map(|e| match e {
                BuildEvent::Step { command, .. } => Some(command.clone()),
                _ => None,
            })
            .expect("step event emitted");
        assert_eq!(step_cmd, "true  (in nested/subproj)");
    }

    #[test]
    fn runs_a_failing_build_and_reports_messages() {
        if cfg!(windows) {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        write(&root, "main.go", "package main\n");
        let script = "echo '# demo'; echo './main.go:1:9: undefined: x' >&2; exit 1";
        let mut step = BuildStep::new("sh", &["-c", script], &root, Format::Go);
        step.env.insert("A".into(), "1".into());
        let plan = BuildPlan { system: BuildSystem::Go, title: "p".into(), steps: vec![step] };
        let events = parking_lot_free::Events::default();
        let result = run(&root, &plan, &CancellationToken::new(), &|e| events.push(e)).unwrap();
        assert!(!result.success);
        assert_eq!((result.errors, result.warnings), (1, 0));
        let m = &result.messages[0];
        assert_eq!(m.path.as_deref(), Some(root.join("main.go").as_path()));
        assert_eq!(m.range, Some(Range::new(Pos::new(0, 8), Pos::new(0, 12))));
        let kinds = events.kinds();
        assert_eq!(kinds.first().map(String::as_str), Some("started"));
        assert!(kinds.iter().any(|k| k == "message") && kinds.iter().any(|k| k == "output"));

        let cancel = CancellationToken::new();
        cancel.cancel();
        let slow = BuildPlan {
            system: BuildSystem::Go,
            title: "p".into(),
            steps: vec![BuildStep::new("sh", &["-c", "sleep 5"], &root, Format::Go)],
        };
        assert_eq!(run(&root, &slow, &cancel, &|_| {}).err().unwrap().kind, ide_core::error::ErrorKind::Cancelled);
    }

    #[cfg(unix)]
    #[test]
    fn a_cancelled_step_runs_its_cleanup() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        let marker = root.join("cleaned");
        let mut step = BuildStep::new("sh", &["-c", "sleep 5"], &root, Format::Go);
        // What a `docker run` step carries: `docker rm --force` of the container it started.
        step.cleanup = Some(Cleanup {
            program: "sh".into(),
            args: vec!["-c".into(), format!("printf done > '{}'", marker.display())],
            env: BTreeMap::new(),
        });
        let plan = BuildPlan { system: BuildSystem::Go, title: "p".into(), steps: vec![step] };
        let token = CancellationToken::new();
        let cancel = token.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            cancel.cancel();
        });
        let started = Instant::now();
        assert_eq!(run(&root, &plan, &token, &|_| {}).err().unwrap().kind, ide_core::error::ErrorKind::Cancelled);
        assert!(started.elapsed() < Duration::from_secs(4), "the step was killed, not waited for");
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "done", "what the step started is ended too");
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_builds_of_one_root_wait_for_each_other() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        std::fs::create_dir_all(&root).unwrap();
        let long = BuildPlan {
            system: BuildSystem::Go,
            title: "p".into(),
            steps: vec![BuildStep::new("sh", &["-c", "sleep 0.6"], &root, Format::Go)],
        };
        let holder_root = root.clone();
        let holder = std::thread::spawn(move || {
            run(&holder_root, &long, &CancellationToken::new(), &|_| {}).unwrap();
        });
        std::thread::sleep(Duration::from_millis(100));
        // The duplicate start of the same project must not compile over the
        // running build's outputs; it waits for the turn.
        let quick = BuildPlan {
            system: BuildSystem::Go,
            title: "p".into(),
            steps: vec![BuildStep::new("sh", &["-c", "true"], &root, Format::Go)],
        };
        let started = Instant::now();
        let waiting = std::sync::atomic::AtomicBool::new(false);
        let res = run(&root, &quick, &CancellationToken::new(), &|e| {
            if matches!(e, BuildEvent::Progress { ref message, .. } if message.starts_with("Waiting for the running build")) {
                waiting.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        })
        .unwrap();
        assert!(res.success);
        assert!(waiting.load(std::sync::atomic::Ordering::Relaxed), "the waiting build says why it has not started");
        let waited = started.elapsed();
        assert!(waited >= Duration::from_millis(450), "the second build waited for the first, took {waited:?}");
        holder.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_cancelled_duplicate_build_gives_up_the_turn_without_blocking() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        std::fs::create_dir_all(&root).unwrap();
        let long = BuildPlan {
            system: BuildSystem::Go,
            title: "p".into(),
            steps: vec![BuildStep::new("sh", &["-c", "sleep 0.6"], &root, Format::Go)],
        };
        let holder_root = root.clone();
        let holder = std::thread::spawn(move || {
            run(&holder_root, &long, &CancellationToken::new(), &|_| {}).unwrap();
        });
        std::thread::sleep(Duration::from_millis(100));
        let cancel = CancellationToken::new();
        cancel.cancel();
        let plan = BuildPlan {
            system: BuildSystem::Go,
            title: "p".into(),
            steps: vec![BuildStep::new("sh", &["-c", "true"], &root, Format::Go)],
        };
        let started = Instant::now();
        let error = run(&root, &plan, &cancel, &|_| {}).unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
        assert!(started.elapsed() < Duration::from_millis(450), "cancelled without waiting: {:?}", started.elapsed());
        holder.join().unwrap();
    }

    mod parking_lot_free {
        use super::super::BuildEvent;
        use std::sync::Mutex;

        #[derive(Default)]
        pub struct Events(Mutex<Vec<String>>);

        impl Events {
            pub fn push(&self, e: BuildEvent) {
                let kind = serde_json::to_value(&e).unwrap()["kind"].as_str().unwrap().to_owned();
                self.0.lock().unwrap().push(kind);
            }
            pub fn kinds(&self) -> Vec<String> {
                self.0.lock().unwrap().clone()
            }
        }
    }

    fn reactor_model() -> BuildModel {
        let project = |dir: &str, deps: &[&str]| maven::MavenProject {
            pom: format!("{dir}/pom.xml"),
            dir: dir.into(),
            group_id: "probe".into(),
            artifact_id: dir.into(),
            version: "1".into(),
            aggregated: true,
            dependencies: deps
                .iter()
                .map(|d| maven::MavenDependency {
                    group_id: "probe".into(),
                    artifact_id: (*d).into(),
                    version: Some("1".into()),
                    scope: "compile".into(),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        };
        let mut projects = vec![
            project("app", &["middle"]),
            project("middle", &["lib"]),
            project("lib", &["app"]),
            project("unrelated", &[]),
        ];
        projects.insert(
            0,
            maven::MavenProject {
                pom: "pom.xml".into(),
                artifact_id: "reactor".into(),
                command: "mvnw".into(),
                modules: projects.iter().map(|p| p.pom.clone()).collect(),
                options: vec!["-s".into(), "settings.xml".into()],
                env: BTreeMap::from([("JAVA_HOME".into(), "/jdk".into())]),
                ..Default::default()
            },
        );
        BuildModel { maven: Some(maven::MavenModel { projects, ..Default::default() }), ..Default::default() }
    }

    #[test]
    fn mixed_launch_detection_follows_only_reactor_dependencies() {
        for extension in ["kt", "groovy", "scala"] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path();
            let mut model = reactor_model();
            write(root, "app/src/main/java/Application.java", "class Application {}");
            write(root, &format!("unrelated/src/main/java/Other.{extension}"), "");
            assert!(!launch_has_non_java_sources(root, &model, &root.join("app"), false));
            write(root, &format!("lib/src/main/java/Channel.{extension}"), "");
            assert!(launch_has_non_java_sources(root, &model, &root.join("app"), false));
            assert_eq!(
                maven_launch_projects(root, model.maven.as_ref().unwrap(), &root.join("app"), false).len(),
                3,
                "cycles terminate"
            );
            let m = model.maven.as_mut().unwrap();
            m.projects[2].dependencies[0].scope = "test".into();
            assert!(
                !launch_has_non_java_sources(root, &model, &root.join("app"), true),
                "upstream test dependencies are not transitive"
            );
            let m = model.maven.as_mut().unwrap();
            m.projects[1].dependencies[0].scope = "test".into();
            m.projects[2].dependencies[0].scope = "compile".into();
            assert!(!launch_has_non_java_sources(root, &model, &root.join("app"), false));
            assert!(launch_has_non_java_sources(root, &model, &root.join("app"), true));
            model.maven.as_mut().unwrap().projects[2].dependencies[0].version = Some("external".into());
            assert!(!launch_has_non_java_sources(root, &model, &root.join("app"), true));
            model.maven.as_mut().unwrap().projects[2].dependencies[0].version = Some("1".into());
            model.maven.as_mut().unwrap().projects[3].aggregated = false;
            model.maven.as_mut().unwrap().projects[0].modules.retain(|p| p != "lib/pom.xml");
            assert!(
                !launch_has_non_java_sources(root, &model, &root.join("app"), true),
                "another linked reactor is external"
            );
        }
    }

    #[test]
    fn maven_upstream_projects_honors_exclusions_wildcards_and_diamonds() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let project = |dir: &str, deps: Vec<maven::MavenDependency>| maven::MavenProject {
            pom: format!("{dir}/pom.xml"),
            dir: dir.into(),
            group_id: "demo".into(),
            artifact_id: dir.into(),
            version: "1".into(),
            aggregated: true,
            dependencies: deps,
            ..Default::default()
        };
        let dep = |artifact: &str, exclusions: &[(&str, &str)]| maven::MavenDependency {
            group_id: "demo".into(),
            artifact_id: artifact.into(),
            version: Some("1".into()),
            scope: "compile".into(),
            exclusions: exclusions
                .iter()
                .map(|(g, a)| maven::MavenExclusion { group_id: (*g).into(), artifact_id: (*a).into() })
                .collect(),
            ..Default::default()
        };

        // S -> A -> B (excludes C) -> C: C must be omitted from S's classpath projects.
        let make_model = |projects: Vec<maven::MavenProject>| {
            let mut all = projects;
            all.insert(
                0,
                maven::MavenProject {
                    pom: "pom.xml".into(),
                    artifact_id: "reactor".into(),
                    modules: all.iter().map(|p| p.pom.clone()).collect(),
                    ..Default::default()
                },
            );
            maven::MavenModel { projects: all, ..Default::default() }
        };
        let names = |m: &maven::MavenModel| -> Vec<String> {
            maven_classpath_projects(root, m, &root.join("s"), false)
                .into_iter()
                .map(|p| p.artifact_id.clone())
                .collect()
        };

        let basic = make_model(vec![
            project("s", vec![dep("a", &[])]),
            project("a", vec![dep("b", &[("demo", "c")])]),
            project("b", vec![dep("c", &[])]),
            project("c", vec![]),
        ]);
        assert_eq!(names(&basic), vec!["s", "a", "b"]);

        // Wildcard *:* on A -> B keeps B itself while excluding B's transitive module C.
        let wildcard = make_model(vec![
            project("s", vec![dep("a", &[])]),
            project("a", vec![dep("b", &[("*", "*")])]),
            project("b", vec![dep("c", &[])]),
            project("c", vec![]),
        ]);
        assert_eq!(names(&wildcard), vec!["s", "a", "b"]);

        // Diamond: S -> A -> B (excludes C) AND S -> D -> B (no exclusion) -> C must remain
        // included regardless of which branch reaches B first.
        let diamond_a_first = make_model(vec![
            project("s", vec![dep("a", &[]), dep("d", &[])]),
            project("a", vec![dep("b", &[("demo", "c")])]),
            project("d", vec![dep("b", &[])]),
            project("b", vec![dep("c", &[])]),
            project("c", vec![]),
        ]);
        let mut got = names(&diamond_a_first);
        got.sort();
        assert_eq!(got, vec!["a", "b", "c", "d", "s"]);

        let diamond_d_first = make_model(vec![
            project("s", vec![dep("d", &[]), dep("a", &[])]),
            project("a", vec![dep("b", &[("demo", "c")])]),
            project("d", vec![dep("b", &[])]),
            project("b", vec![dep("c", &[])]),
            project("c", vec![]),
        ]);
        let mut got = names(&diamond_d_first);
        got.sort();
        assert_eq!(got, vec!["a", "b", "c", "d", "s"]);
    }

    #[test]
    fn maven_exclusions_inherit_from_dependency_management_and_survive_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cache = root.join("cache");
        write(
            root,
            "pom.xml",
            r#"<project>
              <groupId>demo</groupId><artifactId>parent</artifactId><version>1</version>
              <packaging>pom</packaging>
              <modules><module>c</module><module>b</module><module>a</module><module>s</module></modules>
              <dependencyManagement><dependencies>
                <dependency>
                  <groupId>${project.groupId}</groupId><artifactId>b</artifactId><version>1</version>
                  <exclusions><exclusion><groupId>${project.groupId}</groupId><artifactId>c</artifactId></exclusion></exclusions>
                </dependency>
              </dependencies></dependencyManagement>
            </project>"#,
        );
        write(
            root,
            "c/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>c</artifactId></project>"#,
        );
        write(
            root,
            "b/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>b</artifactId>
            <dependencies><dependency><groupId>demo</groupId><artifactId>c</artifactId><version>1</version></dependency></dependencies></project>"#,
        );
        write(
            root,
            "a/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>a</artifactId>
            <dependencies><dependency><groupId>demo</groupId><artifactId>b</artifactId></dependency></dependencies></project>"#,
        );
        write(
            root,
            "s/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>s</artifactId>
            <dependencies><dependency><groupId>demo</groupId><artifactId>a</artifactId><version>1</version></dependency></dependencies></project>"#,
        );

        let model = crate::load(root, &cache, None);
        let m = model.maven.as_ref().unwrap();
        let names: Vec<_> = maven_classpath_projects(root, m, &root.join("s"), false)
            .into_iter()
            .map(|p| p.artifact_id.as_str())
            .collect();
        assert_eq!(names, vec!["s", "a", "b"]);
    }

    #[test]
    fn pure_java_maven_ignores_uncompiled_non_java_files_and_resources() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cache = root.join("cache");
        write(
            root,
            "pom.xml",
            r#"<project>
              <modelVersion>4.0.0</modelVersion>
              <groupId>com.example</groupId>
              <artifactId>reactor</artifactId>
              <version>1.0.0</version>
              <packaging>pom</packaging>
              <modules><module>lib</module><module>app</module></modules>
            </project>"#,
        );
        write(
            root,
            "lib/pom.xml",
            r#"<project>
              <modelVersion>4.0.0</modelVersion>
              <parent><groupId>com.example</groupId><artifactId>reactor</artifactId><version>1.0.0</version></parent>
              <artifactId>lib</artifactId>
            </project>"#,
        );
        write(
            root,
            "app/pom.xml",
            r#"<project>
              <modelVersion>4.0.0</modelVersion>
              <parent><groupId>com.example</groupId><artifactId>reactor</artifactId><version>1.0.0</version></parent>
              <artifactId>app</artifactId>
              <dependencies>
                <dependency><groupId>com.example</groupId><artifactId>lib</artifactId><version>1.0.0</version></dependency>
              </dependencies>
            </project>"#,
        );
        write(root, "app/src/main/java/App.java", "class App {}");
        write(root, "lib/src/main/java/com/example/script.groovy", "println 'hi'");
        write(root, "lib/src/main/resources/scripts/rule.groovy", "println 'rule'");
        write(root, "lib/src/main/java/com/example/Note.kt", "fun f() {}");
        write(root, "lib/src/main/java/com/example/Note.scala", "object Note");

        let model = crate::load(root, &cache, Some(root.join("m2")));
        assert!(!launch_has_non_java_sources(root, &model, &root.join("app"), false));
        assert!(!launch_has_non_java_sources(root, &model, &root.join("app"), true));
        assert!(!has_non_java_sources(&root.join("nonexistent")));

        // Resource directories are never treated as compiled sources, even in the 1-arg helper.
        let res_only = tmp.path().join("res-only");
        write(&res_only, "src/main/resources/scripts/rule.groovy", "println 'rule'");
        write(&res_only, "src/test/resources/fixture.kt", "class Fixture");
        assert!(!has_non_java_sources(&res_only));
        assert!(!launch_has_non_java_sources(root, &BuildModel::default(), &res_only, true));
    }

    #[test]
    fn maven_non_java_detection_respects_compiler_plugins_compiler_id_extensions_and_scope() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cache = root.join("cache");
        let load = || crate::load(root, &cache, Some(root.join("m2")));

        // 1. gmavenplus-plugin on lib with a Spock test only: main launch stays on jbuild, test launch delegates.
        write(
            root,
            "pom.xml",
            r#"<project>
              <modelVersion>4.0.0</modelVersion>
              <groupId>com.example</groupId>
              <artifactId>reactor</artifactId>
              <version>1.0.0</version>
              <packaging>pom</packaging>
              <modules><module>lib</module><module>app</module></modules>
            </project>"#,
        );
        write(
            root,
            "lib/pom.xml",
            r#"<project>
              <modelVersion>4.0.0</modelVersion>
              <parent><groupId>com.example</groupId><artifactId>reactor</artifactId><version>1.0.0</version></parent>
              <artifactId>lib</artifactId>
              <build><plugins><plugin>
                <groupId>org.codehaus.gmavenplus</groupId>
                <artifactId>gmavenplus-plugin</artifactId>
              </plugin></plugins></build>
            </project>"#,
        );
        write(
            root,
            "app/pom.xml",
            r#"<project>
              <modelVersion>4.0.0</modelVersion>
              <parent><groupId>com.example</groupId><artifactId>reactor</artifactId><version>1.0.0</version></parent>
              <artifactId>app</artifactId>
              <dependencies>
                <dependency><groupId>com.example</groupId><artifactId>lib</artifactId><version>1.0.0</version></dependency>
              </dependencies>
            </project>"#,
        );
        write(root, "lib/src/test/groovy/LibSpec.groovy", "class LibSpec {}");
        write(root, "lib/src/main/resources/scripts/runtime.groovy", "1 + 1");
        let model = load();
        assert!(!launch_has_non_java_sources(root, &model, &root.join("lib"), false));
        assert!(launch_has_non_java_sources(root, &model, &root.join("lib"), true));
        assert!(!launch_has_non_java_sources(root, &model, &root.join("app"), false));
        assert!(!launch_has_non_java_sources(root, &model, &root.join("app"), true));

        // Upstream test-jar dependency compiles lib's tests even for app's main launch.
        write(
            root,
            "app/pom.xml",
            r#"<project>
              <modelVersion>4.0.0</modelVersion>
              <parent><groupId>com.example</groupId><artifactId>reactor</artifactId><version>1.0.0</version></parent>
              <artifactId>app</artifactId>
              <dependencies>
                <dependency><groupId>com.example</groupId><artifactId>lib</artifactId><version>1.0.0</version><type>test-jar</type></dependency>
              </dependencies>
            </project>"#,
        );
        assert!(launch_has_non_java_sources(root, &load(), &root.join("app"), false));

        // 2. Inherited kotlin-maven-plugin from parent POM detects Kotlin under a package named `resources`,
        //    while ignoring uncompiled Groovy scripts when only Kotlin is configured.
        write(
            root,
            "pom.xml",
            r#"<project>
              <modelVersion>4.0.0</modelVersion>
              <groupId>com.example</groupId>
              <artifactId>reactor</artifactId>
              <version>1.0.0</version>
              <packaging>pom</packaging>
              <modules><module>lib</module><module>app</module></modules>
              <build><plugins><plugin>
                <groupId>org.jetbrains.kotlin</groupId>
                <artifactId>kotlin-maven-plugin</artifactId>
              </plugin></plugins></build>
            </project>"#,
        );
        write(
            root,
            "lib/pom.xml",
            r#"<project>
              <modelVersion>4.0.0</modelVersion>
              <parent><groupId>com.example</groupId><artifactId>reactor</artifactId><version>1.0.0</version></parent>
              <artifactId>lib</artifactId>
            </project>"#,
        );
        write(root, "lib/src/main/java/script.groovy", "println 1");
        assert!(!launch_has_non_java_sources(root, &load(), &root.join("lib"), false));
        write(root, "lib/src/main/kotlin/com/example/resources/Helper.kt", "class Helper");
        assert!(launch_has_non_java_sources(root, &load(), &root.join("lib"), false));

        // 3. Non-javac `<compilerId>` (e.g. groovy-eclipse-compiler), missing parent, and `.mvn/extensions.xml`
        //    conservatively detect non-Java sources.
        let ec = tmp.path().join("groovy-eclipse");
        write(
            &ec,
            "pom.xml",
            r#"<project>
              <modelVersion>4.0.0</modelVersion>
              <groupId>com.example</groupId>
              <artifactId>ec</artifactId>
              <version>1.0.0</version>
              <build><plugins><plugin>
                <artifactId>maven-compiler-plugin</artifactId>
                <configuration><compilerId>groovy-eclipse-compiler</compilerId></configuration>
              </plugin></plugins></build>
            </project>"#,
        );
        write(&ec, "src/main/java/A.groovy", "class A {}");
        let ec_model = crate::load(&ec, &ec.join("cache"), Some(root.join("m2")));
        assert!(launch_has_non_java_sources(&ec, &ec_model, &ec, false));

        let missing = tmp.path().join("missing-parent");
        write(
            &missing,
            "pom.xml",
            r#"<project>
              <modelVersion>4.0.0</modelVersion>
              <parent><groupId>com.missing</groupId><artifactId>ext-parent</artifactId><version>1.0</version></parent>
              <artifactId>child</artifactId>
            </project>"#,
        );
        write(&missing, "src/main/java/A.groovy", "class A {}");
        let missing_model = crate::load(&missing, &missing.join("cache"), Some(root.join("m2")));
        assert!(launch_has_non_java_sources(&missing, &missing_model, &missing, false));

        let ext = tmp.path().join("core-ext");
        write(
            &ext,
            "pom.xml",
            r#"<project>
              <modelVersion>4.0.0</modelVersion>
              <groupId>com.example</groupId>
              <artifactId>ext</artifactId>
              <version>1.0.0</version>
            </project>"#,
        );
        write(&ext, ".mvn/extensions.xml", "<extensions/>");
        write(&ext, "src/main/java/A.groovy", "class A {}");
        let ext_model = crate::load(&ext, &ext.join("cache"), Some(root.join("m2")));
        assert!(launch_has_non_java_sources(&ext, &ext_model, &ext, false));

        // 4. Non-Maven (Gradle / plain) launch skips src/test on main launches and includes it on test launches.
        let gradle = tmp.path().join("gradle-app");
        write(&gradle, "src/test/groovy/AppSpec.groovy", "class AppSpec {}");
        assert!(!launch_has_non_java_sources(&gradle, &BuildModel::default(), &gradle, false));
        assert!(launch_has_non_java_sources(&gradle, &BuildModel::default(), &gradle, true));
    }

    #[test]
    fn maven_launch_steps_use_reactor_settings_and_launch_scope() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "app/pom.xml", "<project/>");
        let model = reactor_model();
        for (test, goal) in [(false, "process-classes"), (true, "process-test-classes")] {
            // A normal launch is incremental: no `clean` (IDEA's Make, not Rebuild).
            let plan = launch_plan(root, &model, &root.join("app"), test, BuildKind::Build, &CancellationToken::new())
                .unwrap();
            let step = &plan.steps[0];
            assert_eq!(step.cwd, root);
            assert_eq!(step.program, "mvnw");
            assert_eq!(step.env["JAVA_HOME"], "/jdk");
            assert_eq!(
                step.args,
                [
                    "-B",
                    "-Dstyle.color=never",
                    maven::LOCAL_REPO_TRACKING_ARG,
                    "-s",
                    "settings.xml",
                    "-Djacoco.skip=true",
                    "-pl",
                    "app",
                    "-am",
                    goal
                ]
            );
            // Rebuild cleans first, as IDEA's Rebuild does.
            let plan =
                launch_plan(root, &model, &root.join("app"), test, BuildKind::Rebuild, &CancellationToken::new())
                    .unwrap();
            assert_eq!(
                plan.steps[0].args,
                [
                    "-B",
                    "-Dstyle.color=never",
                    maven::LOCAL_REPO_TRACKING_ARG,
                    "-s",
                    "settings.xml",
                    "-Djacoco.skip=true",
                    "-pl",
                    "app",
                    "-am",
                    "clean",
                    goal
                ]
            );
        }
    }

    #[test]
    fn maven_launch_compiles_reactor_test_jars_in_the_selected_build() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["app", "unrelated"] {
            write(root, &format!("{dir}/pom.xml"), "<project/>");
        }
        let mut model = reactor_model();
        let cancel = CancellationToken::new();
        let launch = |model: &BuildModel, dirs: &[&str]| {
            let modules = dirs.iter().map(|d| root.join(d)).collect::<Vec<_>>();
            let plan = merged_launch_plan(root, model, &modules, false, BuildKind::Rebuild, &cancel).unwrap();
            let args = &plan.steps[0].args;
            assert!(args.windows(2).any(|a| a == ["clean", "process-classes"]), "{args:?}");
            args.iter().any(|arg| arg == LAUNCH_TEST_JARS)
        };
        let projects = &mut model.maven.as_mut().unwrap().projects;
        projects[3].dependencies.clear();
        projects[3].version = "3.1.0-local".into();
        let dep = &mut projects[2].dependencies[0];
        dep.version = Some("3.1.0-local".into());
        dep.kind = "test-jar".into();
        dep.scope = "test".into();
        assert!(!launch(&model, &["unrelated"]));
        assert!(launch(&model, &["unrelated", "app"]));
        let dep = &mut model.maven.as_mut().unwrap().projects[2].dependencies[0];
        dep.kind = "jar".into();
        dep.scope = "compile".into();
        dep.classifier = Some("tests".into());
        assert!(launch(&model, &["app"]));
        model.maven.as_mut().unwrap().projects[2].dependencies[0].version = Some("3.1.0".into());
        assert!(!launch(&model, &["app"]));
    }

    #[test]
    fn sbt_launch_compiles_tests_only_for_a_test_launch() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "build.sbt", "lazy val root = project in file(\".\")\nlazy val core = project\n");
        write(root, "core/src/main/scala/Main.scala", "object Main");
        let model = BuildModel { sbt: crate::sbt::load(root), ..BuildModel::default() };
        let cancel = CancellationToken::new();
        for (module, test, kind, tasks) in [
            ("core", false, BuildKind::Build, vec!["core/compile"]),
            ("core", false, BuildKind::Rebuild, vec!["core/clean", "core/compile"]),
            ("core", true, BuildKind::Build, vec!["core/compile", "core/Test/compile"]),
            ("", false, BuildKind::Build, vec!["compile"]),
            ("", true, BuildKind::Rebuild, vec!["clean", "compile", "Test/compile"]),
        ] {
            let plan = launch_plan(root, &model, &subdir(root, module), test, kind, &cancel).unwrap();
            assert_eq!(plan.system, BuildSystem::Sbt);
            assert_eq!(&plan.steps[0].args[2..], tasks);
        }
    }

    #[test]
    fn launches_of_one_reactor_merge_into_one_module_selection() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["app", "lib", "unrelated"] {
            write(root, &format!("{dir}/pom.xml"), "<project/>");
        }
        let mut model = reactor_model();
        let cancel = CancellationToken::new();
        let modules = |dirs: &[&str]| dirs.iter().map(|d| root.join(d)).collect::<Vec<_>>();
        let selection = |plan: BuildPlan| {
            let args = &plan.steps[0].args;
            args.iter().position(|a| a == "-pl").map(|i| (args[i + 1].clone(), args[i + 2].clone(), args.len()))
        };
        assert_eq!(launch_reactor(root, &model, &root.join("lib")).as_deref(), Some(""));
        let plan = merged_launch_plan(root, &model, &modules(&["lib", "app", "lib"]), false, BuildKind::Build, &cancel)
            .unwrap();
        assert_eq!(plan.steps.len(), 1);
        assert_eq!(plan.steps[0].args.last().unwrap(), "process-classes");
        assert_eq!(selection(plan), Some(("app,lib".into(), "-am".into(), 10)));
        // One module: exactly the single launch's step.
        let single = merged_launch_plan(root, &model, &modules(&["app"]), true, BuildKind::Rebuild, &cancel).unwrap();
        let expected = launch_plan(root, &model, &root.join("app"), true, BuildKind::Rebuild, &cancel).unwrap();
        assert_eq!(single.steps[0].args, expected.steps[0].args);
        // The reactor root among them builds the whole reactor.
        model.maven.as_mut().unwrap().projects[0].packaging = "jar".into();
        let whole = merged_launch_plan(root, &model, &modules(&["app", ""]), false, BuildKind::Build, &cancel).unwrap();
        assert_eq!(selection(whole), None);
        // Another linked reactor can't join the step.
        let m = model.maven.as_mut().unwrap();
        m.projects[4].aggregated = false;
        m.projects[4].command = "other".into();
        m.projects[0].modules.retain(|p| p != "unrelated/pom.xml");
        assert_eq!(launch_reactor(root, &model, &root.join("unrelated")).as_deref(), Some("unrelated"));
        assert!(
            merged_launch_plan(root, &model, &modules(&["app", "unrelated"]), false, BuildKind::Build, &cancel)
                .is_err()
        );
    }

    #[test]
    fn gradle_launch_compiles_tests_only_for_a_test_launch() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("g");
        write(&root, "settings.gradle", "include 'app'");
        write(&root, "build.gradle", "apply plugin: 'java'");
        write(&root, "app/build.gradle", "apply plugin: 'java'");
        let model = crate::load(&root, &tmp.path().join("cache"), None);
        let args = |module: &Path, test, kind| {
            launch_plan(&root, &model, module, test, kind, &CancellationToken::new()).unwrap().steps[0].args.clone()
        };
        let app = root.join("app");
        assert_eq!(args(&app, false, BuildKind::Build), ["--console=plain", ":app:classes"]);
        assert_eq!(args(&app, false, BuildKind::Rebuild), ["--console=plain", ":app:clean", ":app:classes"]);
        assert_eq!(args(&app, true, BuildKind::Build), ["--console=plain", ":app:classes", ":app:testClasses"]);
        assert_eq!(args(&root, false, BuildKind::Build), ["--console=plain", "classes"]);
        assert_eq!(args(&root, true, BuildKind::Build), ["--console=plain", "classes", "testClasses"]);
    }

    #[test]
    fn gradle_builds_the_selected_variant_of_android_modules() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("g");
        write(&root, "settings.gradle", "include 'app', 'lib', 'docs', 'shared'");
        write(&root, "app/build.gradle", "plugins { id 'com.android.application' }");
        write(&root, "lib/build.gradle", "plugins { id 'java-library' }");
        write(&root, "docs/build.gradle", "");
        write(&root, "shared/build.gradle", "plugins { id 'com.android.kotlin.multiplatform.library' }");
        let mut model = crate::load(&root, &tmp.path().join("cache"), None);
        let args = |model: &BuildModel, module: Option<&str>, kind| {
            let module = module.map(|m| root.join(m));
            let plan = super::plan(&root, model, kind, module.as_deref(), None, None, &CancellationToken::new());
            plan.unwrap().steps[0].args[1..].to_vec()
        };
        assert_eq!(args(&model, None, BuildKind::Build), ["classes", "testClasses"]);

        // What a sync reports (`android::add_unit_test_tasks` and the task list).
        for p in &mut model.gradle[0].projects {
            p.android = ["app", "shared"].contains(&p.dir.as_str());
            if p.dir == "app" {
                p.android_variant = Some("freeDebug".into());
                p.tasks =
                    vec![crate::GradleTask { name: "compileFreeDebugUnitTestSources".into(), ..Default::default() }];
            }
        }
        let app = [":app:assembleFreeDebug", ":app:compileFreeDebugUnitTestSources"];
        let lib = [":lib:classes", ":lib:testClasses"];
        assert_eq!(args(&model, Some("app"), BuildKind::Build), app);
        assert_eq!(args(&model, Some("app"), BuildKind::Rebuild), [&[":app:clean"], &app[..]].concat());
        assert_eq!(args(&model, Some("lib"), BuildKind::Build), lib);
        // A module without variants has only `assemble`; one without classes (root, docs) nothing.
        let all = [&app[..], &lib, &[":shared:assemble"]].concat();
        assert_eq!(args(&model, None, BuildKind::Build), all);
        assert_eq!(args(&model, None, BuildKind::Rebuild), [&["clean"], &all[..]].concat());
    }

    #[test]
    fn sibling_reactor_launch_uses_relative_module_selector() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(
            root,
            "parent/pom.xml",
            "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>../common</module><module>../app</module></modules></project>",
        );
        write(
            root,
            "common/pom.xml",
            "<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>parent</artifactId><version>1</version><relativePath>../parent/pom.xml</relativePath></parent><artifactId>common</artifactId></project>",
        );
        write(
            root,
            "app/pom.xml",
            "<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>parent</artifactId><version>1</version><relativePath>../parent/pom.xml</relativePath></parent><artifactId>app</artifactId></project>",
        );
        let model = BuildModel { maven: Some(maven::load(root)), ..Default::default() };
        let plan =
            launch_plan(root, &model, &root.join("app"), false, BuildKind::Build, &CancellationToken::new()).unwrap();
        assert_eq!(plan.steps.len(), 1);
        assert_eq!(plan.steps[0].cwd, root.join("parent"));
        let pl = plan.steps[0].args.iter().position(|a| a == "-pl").unwrap();
        assert_eq!(&plan.steps[0].args[pl..pl + 3], &["-pl", "../app", "-am"]);
    }

    #[cfg(unix)]
    #[test]
    fn external_launch_returns_upstream_outputs_and_blocks_failure_or_cancellation() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(root, "app/pom.xml", "<project/>");
        write(
            root,
            "mvnw",
            "#!/bin/sh\nmkdir -p app/target/classes middle/target/classes lib/target/classes app/target/test-classes\n",
        );
        let wrapper = root.join("mvnw");
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut model = reactor_model();
        model.maven.as_mut().unwrap().projects[0].command = wrapper.to_string_lossy().into_owned();
        let dirs = build_for_launch(
            root,
            &model,
            &root.join("app"),
            true,
            BuildKind::Build,
            &CancellationToken::new(),
            &|_| {},
        )
        .unwrap();
        assert_eq!(
            dirs.class_dirs,
            ["app/target/test-classes", "app/target/classes", "middle/target/classes", "lib/target/classes"]
                .map(|p| root.join(p))
        );
        write(
            root,
            "mvnw",
            "#!/bin/sh\necho '[ERROR] Kotlin compilation failed: unresolved reference broken' >&2\nexit 1\n",
        );
        let error = build_for_launch(
            root,
            &model,
            &root.join("app"),
            false,
            BuildKind::Build,
            &CancellationToken::new(),
            &|_| {},
        )
        .unwrap()
        .failure
        .unwrap();
        assert!(error.contains("Kotlin compilation failed"), "{error}");
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert_eq!(
            build_for_launch(root, &model, &root.join("app"), false, BuildKind::Build, &cancel, &|_| {})
                .unwrap_err()
                .kind,
            ide_core::error::ErrorKind::Cancelled
        );
    }

    #[test]
    fn non_java_launch_class_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        let m = tmp.path();
        assert!(!has_non_java_sources(m));
        write(m, "src/main/java/A.java", "class A {}");
        assert!(!has_non_java_sources(m));
        write(m, "src/main/kotlin/a/App.kt", "fun main() {}");
        assert!(has_non_java_sources(m));
        let g = tmp.path().join("g");
        write(&g, "src/test/groovy/ASpec.groovy", "class ASpec {}");
        assert!(has_non_java_sources(&g));
        for d in ["build/classes/kotlin/main", "build/classes/kotlin/test", "build/resources/main", "target/classes"] {
            std::fs::create_dir_all(m.join(d)).unwrap();
        }
        assert_eq!(
            launch_class_dirs(BuildSystem::Gradle, m, false),
            [m.join("build/classes/kotlin/main"), m.join("build/resources/main")]
        );
        assert_eq!(launch_class_dirs(BuildSystem::Gradle, m, true)[0], m.join("build/classes/kotlin/test"));
        assert_eq!(launch_class_dirs(BuildSystem::Maven, m, true), [m.join("target/classes")]);
    }

    #[test]
    fn a_gradle_launch_lists_the_classes_of_the_projects_it_depends_on() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        write(&root, "settings.gradle", "include 'app', 'lib', 'util', 'other'");
        for module in [".", "app", "lib", "util", "other"] {
            write(&root, &format!("{module}/build.gradle"), "plugins { id 'java' }");
            std::fs::create_dir_all(root.join(module).join("build/classes/java/main")).unwrap();
        }
        let model = crate::load(&root, &tmp.path().join("cache"), None);
        let classes = |module: &str| root.join(module).join("build/classes/java/main");
        // A project is on the class path as its class folder, or as its jar; a jar kept in the root
        // project is not that project.
        let class_paths =
            [classes("app"), classes("lib"), root.join("util/build/libs/util.jar"), root.join("libs/vendor.jar")];
        assert_eq!(
            gradle_launch_output_dirs(&root, &model, vec![classes("app")], &class_paths),
            [classes("app"), classes("lib"), classes("util")]
        );
    }

    #[test]
    fn a_pom_left_out_of_the_model_does_not_take_a_launch_from_gradle() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        write(&root, "build.gradle", "plugins { id 'java' }");
        write(&root, "pom.xml", "<project><artifactId>p</artifactId></project>");
        let mut model = crate::load(&root, &tmp.path().join("cache"), None);
        let system = |model: &BuildModel| {
            launch_plan(&root, model, &root, false, BuildKind::Build, &CancellationToken::new()).unwrap().system
        };
        assert_eq!(system(&model), BuildSystem::Maven);
        model.maven = None;
        assert_eq!(system(&model), BuildSystem::Gradle);
    }

    #[test]
    fn polyglot_root_targets_selected_subproject_or_combines_sibling_builds() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("polyglot");
        write(&root, "Cargo.toml", "[package]\nname = \"root\"\nversion = \"0.1.0\"\n");
        write(
            &root,
            "fixtures/java-app/pom.xml",
            "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>app</artifactId><version>1</version></project>",
        );
        write(&root, "fixtures/kotlin-gradle/build.gradle.kts", "plugins { kotlin(\"jvm\") }\n");
        let model = crate::load(&root, &tmp.path().join("cache"), None);

        let maven = plan(
            &root,
            &model,
            BuildKind::Build,
            Some(&root.join("fixtures/java-app")),
            None,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(maven.system, BuildSystem::Maven);
        assert_eq!(maven.steps.len(), 1);
        assert_eq!(maven.steps[0].cwd, root.join("fixtures/java-app"));

        let gradle = plan(
            &root,
            &model,
            BuildKind::Build,
            Some(&root.join("fixtures/kotlin-gradle")),
            None,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(gradle.system, BuildSystem::Gradle);
        assert_eq!(gradle.steps.len(), 1);
        assert_eq!(gradle.steps[0].cwd, root.join("fixtures/kotlin-gradle"));

        let cargo = plan(&root, &model, BuildKind::Build, Some(&root), None, None, &CancellationToken::new()).unwrap();
        assert_eq!(cargo.system, BuildSystem::Cargo);
        assert_eq!(cargo.steps[0].cwd, root);

        // Folder without a root build file builds both linked Gradle and Maven subprojects on Build Project.
        let mixed = tmp.path().join("mixed");
        write(&mixed, "gradle-app/build.gradle.kts", "plugins { java }\n");
        write(
            &mixed,
            "maven-app/pom.xml",
            "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>m</artifactId><version>1</version></project>",
        );
        let mixed_model = crate::load(&mixed, &tmp.path().join("cache2"), None);
        let all = plan(&mixed, &mixed_model, BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(all.steps.len(), 2);
        assert_eq!(all.steps[0].cwd, mixed.join("gradle-app"));
        assert_eq!(all.steps[1].cwd, mixed.join("maven-app"));
        // A root package.json with scripts only doesn't hide them; one with TypeScript sources is the build.
        write(&mixed, "package.json", r#"{"scripts":{"dev":"node dev.mjs"}}"#);
        let all = plan(&mixed, &mixed_model, BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(all.steps.len(), 2);
        write(&mixed, "tsconfig.json", "{}");
        let ts = plan(&mixed, &mixed_model, BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert_eq!(ts.system, BuildSystem::TypeScript);
    }

    #[test]
    fn go_directory_target_builds_that_package_without_stepping_to_parent() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("go-app");
        write(&root, "go.mod", "module example.com/app\n\ngo 1.22\n");
        write(&root, "cmd/server/main.go", "package main\nfunc main() {}\n");

        let pkg = plan(
            &root,
            &BuildModel::default(),
            BuildKind::Build,
            Some(&root.join("cmd/server")),
            None,
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(pkg.system, BuildSystem::Go);
        assert_eq!(pkg.steps[0].cwd, root);
        assert_eq!(pkg.steps[0].args, ["build", "./cmd/server/..."]);

        let whole =
            plan(&root, &BuildModel::default(), BuildKind::Build, Some(&root), None, None, &CancellationToken::new())
                .unwrap();
        assert_eq!(whole.steps[0].cwd, root);
        assert_eq!(whole.steps[0].args, ["build", "./..."]);
    }

    #[test]
    fn dotnet_ef_builds_the_startup_project_then_runs_without_building() {
        let dir = tempfile::tempdir().unwrap();
        let (data, app) = (dir.path().join("Data/Data.csproj"), dir.path().join("App/App.csproj"));
        for file in [&data, &app] {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "<Project />").unwrap();
        }
        let args = ["migrations".to_owned(), "add".to_owned(), "Init".to_owned()];
        let plan = super::dotnet_ef_plan(&data, &app, "net10.0", &args).unwrap();
        assert_eq!(plan.title, "dotnet ef migrations add Data.csproj");
        let [build, ef] = &plan.steps[..] else { panic!("two steps") };
        assert_eq!(build.args, ["build", "App.csproj", "-nologo", "-clp:NoSummary", "--framework", "net10.0"]);
        assert_eq!(build.cwd, app.parent().unwrap());
        // The tool manifest is found from the migrations project's folder.
        assert_eq!(ef.cwd, data.parent().unwrap());
        let (data_arg, app_arg) = (data.to_string_lossy(), app.to_string_lossy());
        let expected = ["ef", "migrations", "add", "Init", "--project", &data_arg, "--startup-project", &app_arg];
        assert_eq!(ef.args[..8], expected);
        assert_eq!(ef.args[8..], ["--framework", "net10.0", "--no-build"]);
        assert!(!super::dotnet_ef_plan(&data, &app, "", &args).unwrap().steps[1].args.contains(&"--framework".into()));
        assert!(super::dotnet_ef_plan(&dir.path().join("Gone.csproj"), &app, "", &args).is_err());
        assert!(super::dotnet_ef_plan(&data, &dir.path().join("App.sln"), "", &args).is_err());
    }

    #[test]
    fn dotnet_format_runs_on_the_given_solution_or_project() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["App.sln", "App.slnx", "App.csproj", "App.vbproj", "App.fsproj", "A.cs"] {
            std::fs::write(dir.path().join(name), "").unwrap();
        }
        for name in ["App.sln", "App.slnx", "App.csproj", "App.vbproj"] {
            let plan = super::dotnet_format_plan(&dir.path().join(name), false).unwrap();
            assert_eq!(plan.steps[0].args, ["format", name, "--verbosity", "normal"]);
            assert_eq!(plan.steps[0].cwd, dir.path());
            let verify = super::dotnet_format_plan(&dir.path().join(name), true).unwrap();
            assert_eq!(verify.steps[0].args, ["format", name, "--verify-no-changes"]);
        }
        for name in ["App.fsproj", "A.cs", "Missing.sln"] {
            assert!(super::dotnet_format_plan(&dir.path().join(name), false).is_err(), "{name}");
        }
    }

    /// The real `dotnet format` (`-- --ignored`): verifying reports and changes nothing, formatting rewrites.
    #[test]
    #[ignore = "needs the .NET SDK"]
    fn dotnet_format_reports_and_rewrites_with_the_real_sdk() {
        let found = std::process::Command::new("dotnet").arg("--version").output().is_ok_and(|o| o.status.success());
        if !found {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for args in [
            &["new", "console", "-n", "App", "-o", "App"][..],
            &["new", "sln", "-n", "Sln", "--format", "slnx"],
            &["new", "sln", "-n", "Classic", "--format", "sln"],
            &["sln", "Sln.slnx", "add", "App/App.csproj"],
            &["sln", "Classic.sln", "add", "App/App.csproj"],
        ] {
            assert!(std::process::Command::new("dotnet").args(args).current_dir(&root).status().unwrap().success());
        }
        let source = root.join("App").join("中 A.cs");
        let messy = "class A{void M( ){var x=1;}}\n";
        for target in ["Sln.slnx", "Classic.sln", "App/App.csproj"] {
            std::fs::write(&source, messy).unwrap();
            let run = |verify| {
                let plan = super::dotnet_format_plan(&root.join(target), verify).unwrap();
                super::run(&root, &plan, &CancellationToken::new(), &|_| {}).unwrap()
            };
            let verified = run(true);
            assert!(!verified.success, "{target}");
            let message = verified.messages.iter().find(|m| m.code.as_deref() == Some("WHITESPACE")).unwrap();
            assert!(message.path.as_ref().unwrap().ends_with("中 A.cs"), "{message:?}");
            assert_eq!(std::fs::read_to_string(&source).unwrap(), messy);
            assert!(run(false).success, "{target}");
            assert_ne!(std::fs::read_to_string(&source).unwrap(), messy);
            assert!(run(true).success, "{target}");
        }
    }

    #[test]
    fn dotnet_publish_runs_on_one_project_file() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["App.csproj", "App.fsproj", "App.vbproj", "Sln.slnx"] {
            std::fs::write(dir.path().join(name), "").unwrap();
        }
        let options = ["-p:PublishProfile=My Folder".to_owned()];
        for name in ["App.csproj", "App.fsproj", "App.vbproj"] {
            let plan = super::dotnet_publish_plan(&dir.path().join(name), &options).unwrap();
            assert_eq!(
                plan.steps[0].args,
                ["publish", name, "-nologo", "-clp:NoSummary", "-p:PublishProfile=My Folder"]
            );
        }
        for name in ["Sln.slnx", "Missing.csproj"] {
            assert!(super::dotnet_publish_plan(&dir.path().join(name), &[]).is_err(), "{name}");
        }
    }

    /// The `dotnet` CLI only builds SDK-style projects: a legacy (non-SDK-style) project targets
    /// the full .NET Framework, and the SDK's MSBuild dies in `GenerateResource` (MSB4216), so
    /// build/publish plans reject it with an actionable error instead.
    #[test]
    fn dotnet_build_and_publish_reject_a_legacy_framework_project_with_an_actionable_error() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = concat!(
            "<Project xmlns=\"http://schemas.microsoft.com/developer/msbuild/2003\" ToolsVersion=\"15.0\">",
            "<PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion><OutputType>WinExe</OutputType></PropertyGroup>",
            "</Project>"
        );
        std::fs::create_dir_all(dir.path().join("Legacy")).unwrap();
        let project = dir.path().join("Legacy/Legacy.csproj");
        std::fs::write(&project, legacy).unwrap();
        std::fs::write(dir.path().join("LegacyRoot.csproj"), legacy).unwrap();
        for plan in [
            super::dotnet_file_plan(&project, "build", true, &[]).map(|_| ()),
            super::dotnet_file_plan(&project, "publish", false, &[]).map(|_| ()),
            super::dotnet_steps(project.parent().unwrap(), BuildKind::Build, Some(&project)).map(|_| ()),
            super::dotnet_steps(dir.path(), BuildKind::Build, None).map(|_| ()),
        ] {
            let err = plan.unwrap_err().to_string();
            assert!(err.contains("MSBuild"), "{err}");
            assert!(err.contains(".NET Framework"), "{err}");
        }
        // Both legacy markers alone reject too: the msbuild/2003 namespace, or a declared
        // TargetFrameworkVersion without the namespace.
        for (name, xml) in [
            ("LegacyNamespace.csproj", "<Project xmlns=\"http://schemas.microsoft.com/developer/msbuild/2003\" />"),
            (
                "LegacyVersion.csproj",
                "<Project><PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion></PropertyGroup></Project>",
            ),
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, xml).unwrap();
            assert!(super::dotnet_file_plan(&path, "build", true, &[]).is_err(), "{name}");
        }
        // NuGet-only commands stay on the dotnet CLI, where they work for legacy projects.
        assert!(super::dotnet_file_plan(&project, "restore", true, &[]).is_ok());
        // SDK-style, plain and hybrid projects keep building with dotnet.
        for (name, xml) in [
            ("Modern.csproj", "<Project Sdk=\"Microsoft.NET.Sdk\" />"),
            ("Plain.csproj", "<Project />"),
            (
                "Hybrid.csproj",
                "<Project xmlns=\"http://schemas.microsoft.com/developer/msbuild/2003\" Sdk=\"Microsoft.NET.Sdk\" />",
            ),
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, xml).unwrap();
            assert!(super::dotnet_file_plan(&path, "build", true, &[]).is_ok(), "{name}");
            assert!(super::dotnet_steps(dir.path(), BuildKind::Build, Some(&path)).is_ok(), "{name}");
        }
        let sln = dir.path().join("Apps.sln");
        std::fs::write(&sln, "").unwrap();
        assert!(super::dotnet_steps(dir.path(), BuildKind::Build, None).is_ok(), "a solution still builds");
    }

    #[test]
    fn dotnet_commands_run_on_one_solution_or_project_file() {
        use super::DotnetCommand;
        let dir = tempfile::tempdir().unwrap();
        for name in ["App.csproj", "Sln.sln", "Sln.slnx", "notes.txt"] {
            std::fs::write(dir.path().join(name), "").unwrap();
        }
        let options = ["--configuration".to_owned(), "Release".to_owned()];
        for (name, command, verb) in [
            ("Sln.sln", DotnetCommand::Build, "build"),
            ("Sln.slnx", DotnetCommand::Clean, "clean"),
            ("App.csproj", DotnetCommand::Restore, "restore"),
        ] {
            let plan = super::dotnet_command_plan(&dir.path().join(name), command, &options).unwrap();
            assert_eq!(plan.title, format!("dotnet {verb} {name}"));
            assert_eq!(plan.steps[0].args, [verb, name, "-nologo", "-clp:NoSummary", "--configuration", "Release"]);
            assert_eq!(plan.steps[0].cwd, dir.path());
        }
        for name in ["notes.txt", "Missing.sln"] {
            assert!(super::dotnet_command_plan(&dir.path().join(name), DotnetCommand::Build, &[]).is_err(), "{name}");
        }
        assert!(super::dotnet_publish_plan(&dir.path().join("Sln.sln"), &[]).is_err(), "publish takes a project");
    }

    /// The real `dotnet publish` (`-- --ignored`): publishes, reports compile errors, and stops
    /// when cancelled.
    #[test]
    #[ignore = "needs the .NET SDK"]
    fn dotnet_publish_publishes_fails_and_cancels_with_the_real_sdk() {
        let found = std::process::Command::new("dotnet").arg("--version").output().is_ok_and(|o| o.status.success());
        if !found {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let new = ["new", "console", "-n", "App", "-o", "App"];
        assert!(std::process::Command::new("dotnet").args(new).current_dir(&root).status().unwrap().success());
        let project = root.join("App").join("App.csproj");
        let options = ["--output".to_owned(), "out dir".to_owned()];
        let plan = super::dotnet_publish_plan(&project, &options).unwrap();

        let published = super::run(&root, &plan, &CancellationToken::new(), &|_| {}).unwrap();
        assert!(published.success);
        let output = root.join("App").join("out dir").join("App.dll");
        assert!(output.is_file());

        std::fs::remove_dir_all(root.join("App").join("out dir")).unwrap();
        let token = CancellationToken::new();
        let cancel = token.clone();
        let result = super::run(&root, &plan, &token, &|e| {
            if matches!(e, BuildEvent::Output { .. }) {
                cancel.cancel();
            }
        });
        assert!(result.is_err(), "a cancelled publish is not a result");
        assert!(!output.exists());

        std::fs::write(root.join("App").join("Program.cs"), "nope\n").unwrap();
        let failed = super::run(&root, &plan, &CancellationToken::new(), &|_| {}).unwrap();
        assert!(!failed.success);
        assert!(failed.messages.iter().any(|m| m.path.as_ref().is_some_and(|p| p.ends_with("Program.cs"))));
    }

    /// `t4` (dotnet-t4): the `T4` variable, else `PATH`, else `~/.dotnet/tools`. With `CI` set a missing
    /// tool fails the test; elsewhere the test skips.
    fn t4_program() -> Option<PathBuf> {
        let exe = if cfg!(windows) { "t4.exe" } else { "t4" };
        let found = std::env::var_os("T4")
            .map(PathBuf::from)
            .into_iter()
            .chain(
                std::env::var_os("HOME")
                    .or_else(|| std::env::var_os("USERPROFILE"))
                    .map(|h| Path::new(&h).join(".dotnet/tools").join(exe)),
            )
            .find(|p| p.is_file())
            .or_else(|| {
                std::process::Command::new("t4")
                    .arg("--version")
                    .output()
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|_| "t4".into())
            });
        assert!(found.is_some() || std::env::var_os("CI").is_none(), "CI needs dotnet-t4 installed");
        found
    }

    #[test]
    fn t4_plan_runs_one_template() {
        let dir = tempfile::tempdir().unwrap();
        let template = dir.path().join("Model.tt");
        std::fs::write(&template, "x").unwrap();
        let plan = super::t4_plan(Path::new("/tools/t4"), &template).unwrap();
        assert_eq!(plan.title, "t4 Model.tt");
        assert_eq!(
            (plan.steps[0].program.as_str(), plan.steps[0].args.as_slice()),
            ("/tools/t4", &["Model.tt".to_owned()][..])
        );
        assert_eq!(plan.steps[0].cwd, dir.path());
        std::fs::write(dir.path().join("Model.cs"), "x").unwrap();
        assert!(super::t4_plan(Path::new("t4"), &dir.path().join("Model.cs")).is_err(), "only .tt templates");
        assert!(super::t4_plan(Path::new("t4"), &dir.path().join("Gone.tt")).is_err());
    }

    /// Renders a template to the file its `output` directive names, and reports a failing one at the
    /// template's own line.
    #[test]
    fn t4_renders_and_reports_errors_with_the_real_tool() {
        let Some(program) = t4_program() else { return };
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let template = root.join("Model.tt");
        std::fs::write(
            &template,
            "<#@ output extension=\".gen.cs\" #>\n<# for (int i = 0; i < 2; i++) { #>\nclass C<#= i #> {}\n<# } #>\n",
        )
        .unwrap();
        let plan = super::t4_plan(&program, &template).unwrap();
        let done = super::run(&root, &plan, &CancellationToken::new(), &|_| {}).unwrap();
        assert!(done.success, "{:?}", done.messages);
        let text = std::fs::read_to_string(root.join("Model.gen.cs")).unwrap();
        assert!(text.contains("class C0 {}") && text.contains("class C1 {}"), "{text}");

        std::fs::write(&template, "<# int x = \"s\"; #>\n").unwrap();
        let failed = super::run(&root, &plan, &CancellationToken::new(), &|_| {}).unwrap();
        assert!(!failed.success);
        let at = failed.messages.iter().find(|m| m.path.as_deref() == Some(template.as_path()));
        assert_eq!(at.and_then(|m| m.range).map(|r| r.start.line), Some(0), "{:?}", failed.messages);
    }
}
