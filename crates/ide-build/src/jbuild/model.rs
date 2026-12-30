//! The build model of a Maven reactor or Gradle build as the build tool itself configures it,
//! recorded by the prepare run (`java/java-build` `BuildModel`, `gradle-build.init.gradle`), and when that run is due.
use super::*;
use std::fs;
use std::hash::{Hash, Hasher};

/// `model.json` of the prepare run (see `BuildModel.java`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReactorModel {
    pub version: u32,
    pub projects: Vec<ProjectModel>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectModel {
    /// Absolute project directory.
    pub dir: PathBuf,
    pub group_id: String,
    pub artifact_id: String,
    pub version: String,
    pub packaging: String,
    pub main: SourceSet,
    pub test: SourceSet,
    /// Executions in the compile phases that aren't javac (`group:artifact:goal@id`).
    #[serde(default)]
    pub other_compilers: Vec<String>,
    /// Test source generators the prepare run doesn't reach.
    #[serde(default)]
    pub test_generators: Vec<String>,
    #[serde(default)]
    pub problems: Vec<String>,
    /// The Gradle project path (`:`, `:app`); `None` for Maven.
    #[serde(default)]
    pub gradle_path: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceSet {
    pub source_roots: Vec<PathBuf>,
    pub output: PathBuf,
    /// Gradle keeps processed resources beside, rather than inside, its classes output.
    /// Maven omits this field because its resources are combined with `output`.
    #[serde(default)]
    pub resource_output: PathBuf,
    /// The build tool's build directory, when it is different from the output's parent.
    /// Gradle needs this to clean shared output without deleting classes another task owns.
    #[serde(default)]
    pub build_dir: PathBuf,
    pub classpath: Vec<PathBuf>,
    pub runtime_classpath: Vec<PathBuf>,
    #[serde(default)]
    pub resources: Vec<ResourceRoot>,
    pub compiler: Option<CompilerConfig>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceRoot {
    pub directory: PathBuf,
    #[serde(default)]
    pub filtering: bool,
    pub target_path: Option<String>,
    #[serde(default)]
    pub includes: Vec<String>,
    #[serde(default)]
    pub excludes: Vec<String>,
}

impl SourceSet {
    /// The folder whose files belong on the runtime classpath for this source set's resources.
    /// Older Maven models have no `resourceOutput`, and Maven's classes/resources are combined.
    pub fn resource_output(&self) -> &Path {
        if self.resource_output.as_os_str().is_empty() { &self.output } else { &self.resource_output }
    }
}

/// maven-compiler-plugin's configuration of one source set, as its mojo was configured.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CompilerConfig {
    pub compiler_id: Option<String>,
    pub source: Option<String>,
    pub target: Option<String>,
    pub release: Option<String>,
    pub encoding: Option<String>,
    pub parameters: Option<bool>,
    pub debug: Option<bool>,
    pub debuglevel: Option<String>,
    pub proc: Option<String>,
    pub enable_preview: Option<bool>,
    pub fork: Option<bool>,
    pub executable: Option<String>,
    pub skip: Option<bool>,
    pub show_warnings: Option<bool>,
    pub show_deprecation: Option<bool>,
    pub generated_sources_directory: Option<PathBuf>,
    #[serde(default)]
    pub includes: Vec<String>,
    #[serde(default)]
    pub excludes: Vec<String>,
    pub annotation_processors: Option<Vec<String>>,
    #[serde(default)]
    pub compiler_args: Vec<String>,
    pub compiler_argument: Option<String>,
    #[serde(default)]
    pub compiler_arguments: BTreeMap<String, Option<String>>,
    pub multi_release_output: Option<bool>,
    pub processor_path: Option<Vec<PathBuf>>,
    pub processor_path_error: Option<String>,
}

impl ReactorModel {
    /// The application output folders of every project's classes and resources.
    pub fn outputs(&self) -> impl Iterator<Item = &Path> {
        self.projects.iter().flat_map(|p| {
            [p.main.output.as_path(), p.main.resource_output(), p.test.output.as_path(), p.test.resource_output()]
        })
    }
}

impl ProjectModel {
    /// Whether the build skips compiling the tests (`maven.test.skip`).
    pub fn skips_tests(&self) -> bool {
        self.test.compiler.as_ref().is_some_and(|c| c.skip == Some(true))
    }

    pub fn key(&self) -> String {
        format!("{}:{}", self.group_id, self.artifact_id)
    }

    pub fn set(&self, test: bool) -> &SourceSet {
        if test { &self.test } else { &self.main }
    }

    /// Why the IDE can't compile this project with javac itself, if it can't. What the POM alone
    /// tells is also checked before a prepare run (`BuildModel.leavesToMaven`).
    pub fn unsupported(&self, test: bool, ignored_maven_compile_goals: &[String]) -> Option<String> {
        // What the build tool couldn't resolve or read: the model would be incomplete.
        if let Some(problem) = self.problems.first() {
            return Some(format!("{}: {problem}", self.artifact_id));
        }
        // Keep the recorded model intact: adding or removing a project override must also
        // affect an already prepared model. Gradle tasks never use Maven overrides.
        let other_compilers: Vec<&str> = self
            .other_compilers
            .iter()
            .filter(|execution| {
                !(self.gradle_path.is_none()
                    && execution.split_once('@').is_some_and(|(goal, _)| {
                        ignored_maven_compile_goals.iter().any(|ignored| ignored.trim() == goal)
                    }))
            })
            .map(String::as_str)
            .collect();
        if !other_compilers.is_empty() {
            return Some(format!("{} also compiles with {}", self.artifact_id, other_compilers.join(", ")));
        }
        if test && !self.test_generators.is_empty() {
            return Some(format!(
                "{} generates test sources with {}",
                self.artifact_id,
                self.test_generators.join(", ")
            ));
        }
        for set in [&self.main, &self.test] {
            let Some(c) = &set.compiler else { continue };
            if c.compiler_id.as_deref().is_some_and(|id| id != "javac") {
                return Some(format!("{} compiles with {}", self.artifact_id, c.compiler_id.as_deref().unwrap()));
            }
            if c.multi_release_output == Some(true) {
                return Some(format!("{} is a multi-release jar", self.artifact_id));
            }
            if let Some(error) = &c.processor_path_error {
                return Some(format!("{}: {error}", self.artifact_id));
            }
        }
        None
    }
}

/// Where the IDE's build of the reactor at `top_dir` keeps its model and outputs: always inside
/// `cache`, also for a project linked from outside the root, whose `top_dir` is absolute.
pub(super) fn reactor_dir(cache: &Path, top_dir: &str) -> PathBuf {
    let base = cache.join("java-build");
    if top_dir.is_empty() { base.join("_root") } else { crate::gradle::state_path(&base, top_dir) }
}

/// Private outputs for projects whose build-tool folders cannot be shared,
/// `<out>/<groupId>.<artifactId>/classes` (`-Dopenidea.build.output=<out>`).
pub(super) fn output_root(cache: &Path, top_dir: &str) -> PathBuf {
    reactor_dir(cache, top_dir).join("out")
}

/// What the recorded model was prepared from.
#[derive(Debug, Deserialize, Serialize)]
pub(super) struct PrepareRecord {
    pub fingerprint: LaunchFingerprint,
    pub model: ReactorModel,
}

const MODEL_VERSION: u32 = 1;

/// Files the model depends on: the POM chains, settings, toolchains, the Maven launcher,
/// linked projects' effective POMs and generator inputs (`proto`, `antlr4`, `avro`…),
/// excluding Java sources and resources.
pub(super) fn prepare_fingerprint(
    root: &Path,
    reactor: &[&maven::MavenProject],
    step: &BuildStep,
    local_repo: Option<PathBuf>,
    jar_version: &str,
    linked: Vec<PathBuf>,
    cancel: &CancellationToken,
) -> IdeResult<Option<LaunchFingerprint>> {
    let local_repo = fingerprint::named_repository(step).or(local_repo);
    let Some(mut inputs) = maven::model_inputs(root, reactor, local_repo.clone()) else { return Ok(None) };
    inputs.extend(linked);
    inputs.extend(fingerprint::named_settings(step));
    for project in reactor {
        // Decides whether the project compiles into Maven's own output folders.
        inputs.push(subdir(root, &project.dir).join(".project"));
        let src = subdir(root, &project.dir).join("src");
        for set in fs::read_dir(&src).into_iter().flatten().flatten() {
            // `src` can be a module itself: the prepare run writes its outputs here.
            if set.file_name() == "target" {
                continue;
            }
            for dir in fs::read_dir(set.path()).into_iter().flatten().flatten() {
                let name = dir.file_name();
                // Tomcat publishes the WAR's web root separately. Its edits need no Maven prepare run.
                if project.packaging == "war" && set.file_name() == "main" && name == "webapp" {
                    continue;
                }
                if dir.path().is_dir() && !matches!(name.to_str(), Some("java" | "resources")) {
                    inputs.push(dir.path());
                }
            }
        }
    }
    for dir in step.cwd.ancestors() {
        inputs.extend(fingerprint::launcher_inputs(dir));
        if dir == root {
            break;
        }
    }
    inputs.push(process::program_path(&step.program, &step.env, &step.cwd));
    if let Some(home) = dirs::home_dir() {
        inputs.extend([home.join(".m2/settings.xml"), home.join(".m2/toolchains.xml")]);
    }
    if let Some(home) = step.env.get("JAVA_HOME") {
        inputs.push(Path::new(home).join("release"));
    }
    inputs.sort();
    inputs.dedup();
    // Hashed: the variables can hold credentials.
    let mut options = std::hash::DefaultHasher::new();
    (local_repo, fingerprint::option_vars(step)).hash(&mut options);
    let options = options.finish();
    let parameters =
        serde_json::to_string(&(MODEL_VERSION, jar_version, &step.program, &step.args, &step.env, options))
            .map_err(|e| IdeError::internal(e.to_string()))?;
    Ok(Some(LaunchFingerprint::new(parameters, fingerprint::scan_all(root, inputs, cancel)?)))
}

pub(super) fn load_record(dir: &Path) -> Option<PrepareRecord> {
    let record: PrepareRecord = serde_json::from_slice(&fs::read(dir.join("prepare.json")).ok()?).ok()?;
    (record.model.version == MODEL_VERSION).then_some(record)
}

pub(super) fn save_record(dir: &Path, record: &PrepareRecord) -> IdeResult<()> {
    write_json(&dir.join("prepare.json"), record)
}

pub(super) fn write_json(path: &Path, value: &impl Serialize) -> IdeResult<()> {
    let parent = path.parent().ok_or_else(|| IdeError::internal("no parent folder"))?;
    fs::create_dir_all(parent)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    {
        use std::io::Write as _;
        let mut writer = std::io::BufWriter::new(file.as_file_mut());
        serde_json::to_writer(&mut writer, value).map_err(|e| IdeError::internal(e.to_string()))?;
        writer.flush()?;
    }
    ide_core::replace::persist(file, path).map_err(|e| {
        let mut error = IdeError::from(e);
        error.message = format!("Cannot save the build state {}: {}", path.display(), error.message);
        error
    })
}

/// Whether the generated source roots the model lists still exist: `mvn clean` removes them.
pub(super) fn generated_roots_exist(model: &ReactorModel) -> bool {
    model.projects.iter().all(|p| {
        [&p.main, &p.test].iter().all(|set| {
            set.source_roots.iter().all(|root| {
                root.exists() || !root.components().any(|c| c.as_os_str() == "target") || is_processor_output(set, root)
            })
        })
    })
}

/// The annotation processors' output folder, which javac writes into and never reads as a root.
pub(super) fn is_processor_output(set: &SourceSet, root: &Path) -> bool {
    set.compiler.as_ref().and_then(|c| c.generated_sources_directory.as_deref()).is_some_and(|dir| dir == root)
}

/// A Maven step at the reactor root running `goals` with the IDE's extension loaded.
pub(super) fn maven_step(
    root: &Path,
    top: &maven::MavenProject,
    jar: &Path,
    output_root: &Path,
    model_file: Option<&Path>,
    extra: &[String],
) -> BuildStep {
    let mut step = maven_build_step(
        &top.command,
        &["-B", "-Dstyle.color=never", maven::LOCAL_REPO_TRACKING_ARG],
        &subdir(root, &top.dir),
    );
    step.args.extend(top.pom_args().into_iter().flatten().map(str::to_owned));
    step.args.extend(top.options.iter().cloned());
    step.args.push(format!("-Dmaven.ext.class.path={}", jar.display()));
    step.args.push(format!("-Dopenidea.build.output={}", output_root.display()));
    if let Some(file) = model_file {
        step.args.push(format!("-Dopenidea.build.model={}", file.display()));
    }
    step.args.extend(extra.iter().cloned());
    step.env = top.env.clone();
    step
}

/// What a prepare run is for, so that `BuildModel.leavesToMaven` can tell whether the IDE can build it.
pub(super) fn maven_target_args(target: Target, ignored_goals: &[String]) -> [String; 2] {
    let (kind, path) = match target {
        Target::Launch { module, test: true, .. } => ("test", module),
        Target::Launch { module, .. } | Target::File(module) => ("main", module),
        Target::Module(path) => ("module", path),
        Target::Project => ("project", Path::new("")),
    };
    let ignored: Vec<&str> = ignored_goals.iter().map(|goal| goal.trim()).collect();
    [
        format!("-Dopenidea.build.target={kind}:{}", path.display()),
        format!("-Dopenidea.build.ignored={}", ignored.join(",")),
    ]
}

/// The init script that gives a Gradle build the IDE's outputs and writes its model.
const GRADLE_INIT_SCRIPT: &str = include_str!("gradle-build.init.gradle");

/// Writes the init script into the build's state folder, and returns its path.
pub(super) fn gradle_init_script(dir: &Path) -> IdeResult<PathBuf> {
    fs::create_dir_all(dir)?;
    let path = dir.join("openidea-build.init.gradle");
    if fs::read_to_string(&path).ok().as_deref() != Some(GRADLE_INIT_SCRIPT) {
        fs::write(&path, GRADLE_INIT_SCRIPT)?;
    }
    Ok(path)
}

/// A Gradle step at the build's root running `tasks` with the IDE's init script.
pub(super) fn gradle_step(
    root: &Path,
    g: &crate::GradleModel,
    init: &Path,
    output_root: &Path,
    model_file: Option<&Path>,
    tasks: &[String],
) -> BuildStep {
    let [no_cache, no_unsafe_cache] = crate::gradle::NO_CONFIGURATION_CACHE;
    let mut step = gradle_build_step(
        &g.command,
        // The init script configures the evaluated projects, which a configuration cache skips.
        &["--console=plain", no_cache, no_unsafe_cache],
        &subdir(root, &g.dir),
    );
    step.args.extend(crate::gradle::no_isolated_projects(&step.cwd, &g.env));
    step.args.extend(["--init-script".to_owned(), init.to_string_lossy().into_owned()]);
    step.args.push(format!("-Popenidea.build.output={}", output_root.display()));
    if let Some(file) = model_file {
        step.args.push(format!("-Popenidea.build.model={}", file.display()));
    }
    step.args.extend(tasks.iter().cloned());
    step.env = g.env.clone();
    step
}

/// Files a Gradle build's model depends on: settings and build scripts (with what they apply),
/// properties, the wrapper and catalogs, `buildSrc`, and generator inputs.
pub(super) fn gradle_prepare_fingerprint(
    root: &Path,
    g: &crate::GradleModel,
    step: &BuildStep,
    jar_version: &str,
    cancel: &CancellationToken,
) -> IdeResult<LaunchFingerprint> {
    let mut inputs = crate::gradle::build_files(root, g);
    let dir = subdir(root, &g.dir);
    inputs.extend([dir.join("buildSrc"), dir.join("gradle"), dir.join("gradlew"), dir.join("gradlew.bat")]);
    for project in &g.projects {
        let src = subdir(root, &project.dir).join("src");
        for set in fs::read_dir(&src).into_iter().flatten().flatten() {
            for generator in fs::read_dir(set.path()).into_iter().flatten().flatten() {
                let name = generator.file_name();
                if generator.path().is_dir() && !matches!(name.to_str(), Some("java" | "resources")) {
                    inputs.push(generator.path());
                }
            }
        }
    }
    inputs.push(process::program_path(&step.program, &step.env, &step.cwd));
    if let Some(home) = dirs::home_dir() {
        inputs.push(home.join(".gradle/gradle.properties"));
        inputs.push(home.join(".gradle/init.d"));
    }
    if let Some(home) = step.env.get("JAVA_HOME") {
        inputs.push(Path::new(home).join("release"));
    }
    inputs.sort();
    inputs.dedup();
    let parameters =
        serde_json::to_string(&(MODEL_VERSION, jar_version, GRADLE_INIT_SCRIPT, &step.program, &step.args, &step.env))
            .map_err(|e| IdeError::internal(e.to_string()))?;
    Ok(LaunchFingerprint::new(parameters, fingerprint::scan_all(root, inputs, cancel)?))
}

pub(super) fn read_model(path: &Path) -> IdeResult<ReactorModel> {
    let bytes = fs::read(path).map_err(|e| IdeError::internal(format!("The build wrote no model ({e})")))?;
    serde_json::from_slice(&bytes).map_err(|e| IdeError::internal(format!("Unreadable build model: {e}")))
}
