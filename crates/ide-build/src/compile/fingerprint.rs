//! Metadata fingerprints for successful Maven launch builds.
mod linked;
mod linked_cache;
pub(super) use linked::{linked_hash, linked_inputs};
#[cfg(test)]
pub(super) use linked_cache::REHASHES;
pub use linked_cache::invalidate_linked_inputs;

use super::*;
use ide_core::maven_config::MavenConfig;
use std::ffi::OsString;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::Read;
use std::time::SystemTime;

/// `(byte length, mtime, blake3 hex)`; the hash is recorded for files inside the project only.
pub(crate) type Stamp = (u64, SystemTime, Option<String>);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LaunchFingerprint {
    version: u32,
    parameters: String,
    /// Per input: a [`Stamp`] for regular files, `None` for
    /// directories and inputs that cannot be resolved. The content hash catches external
    /// edits that preserve both length and mtime (timestamp-preserving tools, coarse
    /// timestamp granularity), which `(length, mtime)` alone would miss. Only files inside
    /// the project are hashed; toolchain inputs such as the JDK's `lib/modules` keep the stamp.
    files: BTreeMap<PathBuf, Option<Stamp>>,
}

/// `blake3` hex of a file's bytes, streamed in chunks so memory stays bounded. An
/// unreadable file records a sentinel so one permission problem does not drop the whole
/// fingerprint (that would just force a normal rebuild).
fn content_hash(path: &Path) -> IdeResult<String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok("missing".into()),
        Err(e) => return Err(e.into()),
    };
    hash_file(&file)
}

fn hash_file(mut file: &fs::File) -> IdeResult<String> {
    let mut hasher = blake3::Hasher::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(hasher.finalize().to_hex().to_string())
}

/// Whether an output folder holds the resource `path` (relative to the project) with the bytes of
/// `hash`. The resource folder is a prefix of `path`: the longest rest found in an output is its copy.
/// Several modules may hold that path; all must have these bytes, or the copy isn't known.
fn copied_as_is(root: &Path, path: &Path, hash: &str, class_dirs: &[PathBuf]) -> bool {
    let source = path.extension().is_some_and(|e| ["java", "kt", "groovy", "scala"].iter().any(|s| e == *s));
    if source || path.is_absolute() {
        return false;
    }
    let mut rest = path.components();
    while rest.next().is_some() && !rest.as_path().as_os_str().is_empty() {
        let mut copies =
            class_dirs.iter().map(|dir| root.join(dir).join(rest.as_path())).filter(|copy| copy.is_file()).peekable();
        if copies.peek().is_some() {
            return copies.all(|copy| content_hash(&copy).is_ok_and(|copied| copied == hash));
        }
    }
    false
}

fn scan(
    root: &Path,
    cache_sources: bool,
    path: &Path,
    files: &mut BTreeMap<PathBuf, Option<Stamp>>,
    ancestors: &mut HashSet<PathBuf>,
    cancel: &CancellationToken,
) -> IdeResult<()> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let meta = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            files.insert(path.to_path_buf(), None);
            return Ok(());
        }
        Err(e) => return Err(e.into()),
    };
    if meta.is_dir() {
        let canonical = ide_core::canonicalize(path)?;
        if !ancestors.insert(canonical.clone()) {
            return Err(IdeError::internal("cyclic launch input directory"));
        }
        // Directory mtimes change on irrelevant JDT writes. File paths detect additions/deletions.
        files.insert(path.to_path_buf(), None);
        for entry in fs::read_dir(path)? {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let entry = entry?;
            let path = entry.path();
            if cache_sources
                && entry.file_type()?.is_file()
                && let Some(stamp) = linked_cache::stamp(&path)?
            {
                files.insert(path, Some(stamp));
            } else {
                scan(root, cache_sources, &path, files, ancestors, cancel)?;
            }
        }
        ancestors.remove(&canonical);
    } else if meta.is_file() {
        let hash = if path.starts_with(root) { Some(content_hash(path)?) } else { None };
        files.insert(path.to_path_buf(), Some((meta.len(), meta.modified()?, hash)));
    } else {
        return Err(IdeError::internal("unsupported launch input file"));
    }
    Ok(())
}

/// One planned step as fingerprinted: resolved program, args, cwd and env.
type StepFingerprint = (PathBuf, Vec<String>, PathBuf, BTreeMap<String, String>);

/// Environment, planned steps and input paths shared by every Maven build
/// fingerprint: the filtered process environment plus the wrapper, settings
/// and JDK files the planned invocation reads.
struct Collected {
    inputs: Vec<PathBuf>,
    environment: BTreeMap<String, String>,
    steps: Vec<StepFingerprint>,
    inherited_hash: u64,
}

fn collect(
    root: &Path,
    projects: &[&maven::MavenProject],
    plan: &BuildPlan,
    local_repo: Option<PathBuf>,
) -> IdeResult<Option<Collected>> {
    let local_repo = plan.steps.first().and_then(named_repository).or(local_repo);
    if plan.steps.iter().any(super::used_open_parent) {
        return Ok(None);
    }
    let Some(mut inputs) = maven::launch_inputs(root, projects, local_repo) else { return Ok(None) };
    let mut environment: BTreeMap<String, String> = std::env::vars()
        .map(|(key, value)| (key.to_ascii_uppercase(), value))
        .filter(|(key, _)| {
            key.starts_with("MAVEN_")
                || key.starts_with("JAVA_")
                || key.starts_with("JDK_")
                || matches!(
                    key.as_str(),
                    "PATH" | "HOME" | "LANG" | "LC_ALL" | "_JAVA_OPTIONS" | "M2_HOME" | "MAVEN_HOME"
                )
        })
        .collect();
    // Explicit step values override the inherited environment just as they do in Command.
    for step in &plan.steps {
        environment.extend(step.env.iter().map(|(key, value)| (key.to_ascii_uppercase(), value.clone())));
        for dir in step.cwd.ancestors() {
            inputs.extend(launcher_inputs(dir));
            if dir == root {
                break;
            }
        }
        let program = process::program_path(&step.program, &step.env, &step.cwd);
        inputs.push(program.clone());
        // Maven installed via a symlink still reads conf from its distribution.
        if let Ok(program) = ide_core::canonicalize(program)
            && let Some(home) = program.parent().and_then(Path::parent)
        {
            for conf in ["conf", "libexec/conf"] {
                inputs.extend([home.join(conf).join("settings.xml"), home.join(conf).join("toolchains.xml")]);
            }
        }
        if !environment.contains_key("JAVA_HOME") {
            let java = process::program_path(if cfg!(windows) { "java.exe" } else { "java" }, &step.env, &step.cwd);
            inputs.push(java.clone());
            if let Ok(java) = ide_core::canonicalize(java)
                && let Some(home) = java.parent().and_then(Path::parent)
            {
                inputs.push(home.join("release"));
            }
        }
        inputs.extend(named_settings(step));
    }
    if let Some(home) = dirs::home_dir() {
        inputs.extend([home.join(".m2/settings.xml"), home.join(".m2/toolchains.xml")]);
    }
    for key in ["MAVEN_HOME", "M2_HOME"] {
        if let Some(home) = environment.get(key) {
            inputs.extend([Path::new(home).join("conf/settings.xml"), Path::new(home).join("conf/toolchains.xml")]);
        }
    }
    if let Some(home) = environment.get("JAVA_HOME") {
        inputs.extend([
            Path::new(home).join("release"),
            Path::new(home).join("lib/modules"),
            Path::new(home).join("lib/tools.jar"),
            Path::new(home).join(if cfg!(windows) { "bin/java.exe" } else { "bin/java" }),
        ]);
    }
    let steps = plan
        .steps
        .iter()
        .map(|s| (process::program_path(&s.program, &s.env, &s.cwd), s.args.clone(), s.cwd.clone(), s.env.clone()))
        .collect();
    // Profiles and plugins can read arbitrary environment variables. Keep a signature
    // of the inherited environment without persisting unrelated credentials.
    let inherited: BTreeMap<_, _> = std::env::vars_os().collect();
    let mut inherited_hash = std::hash::DefaultHasher::new();
    inherited.hash(&mut inherited_hash);
    // The project's own environment is not in it.
    plan.steps.iter().for_each(|step| option_vars(step).hash(&mut inherited_hash));
    Ok(Some(Collected { inputs, environment, steps, inherited_hash: inherited_hash.finish() }))
}

/// What Maven started in or below `dir` reads there, without what the Develocity extension writes
/// to `.mvn` while it runs.
pub(crate) fn launcher_inputs(dir: &Path) -> Vec<PathBuf> {
    let settings = fs::read_dir(dir.join(".mvn")).into_iter().flatten().flatten();
    let mut inputs: Vec<_> =
        settings.filter(|entry| entry.file_name() != ".develocity").map(|entry| entry.path()).collect();
    inputs.extend([dir.join("mvnw"), dir.join("mvnw.cmd")]);
    inputs
}

/// Scans every input, storing project inputs relative to the project.
pub(crate) fn scan_all(
    root: &Path,
    inputs: Vec<PathBuf>,
    cancel: &CancellationToken,
) -> IdeResult<BTreeMap<PathBuf, Option<Stamp>>> {
    scan_with(root, inputs, cancel, |_| false)
}

fn scan_with(
    root: &Path,
    inputs: Vec<PathBuf>,
    cancel: &CancellationToken,
    cache_sources: impl Fn(&Path) -> bool,
) -> IdeResult<BTreeMap<PathBuf, Option<Stamp>>> {
    let mut files = BTreeMap::new();
    for path in inputs {
        scan(root, cache_sources(&path), &path, &mut files, &mut HashSet::new(), cancel)?;
    }
    // Store project inputs relative to the project, including each file's relative path.
    Ok(files.into_iter().map(|(p, stamp)| (p.strip_prefix(root).unwrap_or(&p).to_path_buf(), stamp)).collect())
}

/// The repository Maven takes from `.mvn` or `MAVEN_OPTS`, unless the step or `MAVEN_ARGS` names one.
pub(crate) fn named_repository(step: &BuildStep) -> Option<PathBuf> {
    if step.args.iter().any(|arg| arg.contains("maven.repo.local")) {
        return None;
    }
    // A variable only Maven knows or a second option on the line leaves no such folder.
    let home = dirs::home_dir()?;
    MavenConfig::local_repository_in(&step.cwd, &home, |name| option_var(step, name)).filter(|repo| repo.is_dir())
}

/// `MAVEN_OPTS` and `MAVEN_ARGS` as the step gets them.
pub(crate) fn option_vars(step: &BuildStep) -> [Option<OsString>; 2] {
    ["MAVEN_OPTS", "MAVEN_ARGS"].map(|name| option_var(step, name))
}

fn option_var(step: &BuildStep, name: &str) -> Option<OsString> {
    step.env.get(name).map(Into::into).or_else(|| ide_core::process::host_var_os_in(&step.cwd, name))
}

/// The option files a Maven step reads, also above the project, and the settings and toolchains
/// files its options or `.mvn/maven.config` name.
pub(crate) fn named_settings(step: &BuildStep) -> Vec<PathBuf> {
    let config = MavenConfig::file(&step.cwd);
    let mut files = ["jvm.config", "extensions.xml"].map(|name| config.with_file_name(name)).to_vec();
    files.push(config);
    files.extend(MavenConfig::user_settings_in(&step.cwd));
    for (i, arg) in step.args.iter().enumerate() {
        if matches!(arg.as_str(), "-s" | "--settings" | "-gs" | "--global-settings" | "-t" | "--toolchains")
            && let Some(file) = step.args.get(i + 1)
        {
            files.push(step.cwd.join(file));
        }
        for prefix in ["--settings=", "--global-settings=", "--toolchains="] {
            if let Some(file) = arg.strip_prefix(prefix) {
                files.push(step.cwd.join(file));
            }
        }
    }
    files
}

/// `None` means an input cannot be resolved safely: build normally without reuse.
/// All filesystem work belongs on the caller's blocking thread.
pub fn launch_fingerprint(
    root: &Path,
    model: &BuildModel,
    module: &Path,
    test: bool,
    local_repo: Option<PathBuf>,
    cancel: &CancellationToken,
) -> IdeResult<Option<LaunchFingerprint>> {
    let Some(m) = &model.maven else { return Ok(None) };
    let projects = maven_launch_projects(root, m, module, test);
    if projects.is_empty() {
        return Ok(None);
    }
    let plan = launch_plan(root, model, module, test, BuildKind::Build, cancel)?;
    let Some(collected) = collect(root, &projects, &plan, local_repo)? else { return Ok(None) };
    let Collected { inputs, environment, steps, inherited_hash } = collected;
    let parameters = serde_json::to_string(&(root, module, test, steps, environment, inherited_hash, projects))
        .map_err(|e| IdeError::internal(e.to_string()))?;
    Ok(Some(LaunchFingerprint { version: 2, parameters, files: scan_all(root, inputs, cancel)? }))
}

/// Inputs fingerprint of a menu build (`Build Project` / `Build Module`): the
/// built modules' sources, resources and POM chain plus the exact planned
/// steps, so an unchanged project skips Maven entirely (#2476). Only `Build`
/// callers reuse it, never `Rebuild` or `Artifacts`; `None` disables reuse.
/// All filesystem work belongs on the caller's blocking thread.
pub fn menu_fingerprint(
    root: &Path,
    model: &BuildModel,
    file: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<Option<LaunchFingerprint>> {
    let plan = plan(root, model, BuildKind::Build, file, None, None, cancel)?;
    menu_fingerprint_for_plan(root, model, file, &plan, cancel)
}

/// [`menu_fingerprint`] for a menu build whose [`BuildPlan`] is already known: `None` when it
/// is not a Maven build (other build systems use their own up-to-date checks).
pub(crate) fn menu_fingerprint_for_plan(
    root: &Path,
    model: &BuildModel,
    file: Option<&Path>,
    plan: &BuildPlan,
    cancel: &CancellationToken,
) -> IdeResult<Option<LaunchFingerprint>> {
    if plan.system != BuildSystem::Maven {
        return Ok(None);
    }
    let Some(m) = &model.maven else { return Ok(None) };
    let projects = menu_projects(root, m, file);
    if projects.is_empty() {
        return Ok(None);
    }
    let Some(collected) = collect(root, &projects, plan, None)? else { return Ok(None) };
    let Collected { inputs, environment, steps, inherited_hash } = collected;
    let scope = file.map(|f| rel_str(root, f));
    let parameters = serde_json::to_string(&("menu-build", scope, steps, environment, inherited_hash))
        .map_err(|e| IdeError::internal(e.to_string()))?;
    Ok(Some(LaunchFingerprint { version: 2, parameters, files: scan_all(root, inputs, cancel)? }))
}

/// The Maven projects a menu build of `file` covers.
fn menu_projects<'a>(root: &Path, m: &'a maven::MavenModel, file: Option<&Path>) -> Vec<&'a maven::MavenProject> {
    // A project build walks every linked project.
    let Some(file) = file else { return m.projects.iter().collect() };
    // The innermost linked project owning the file, as in single-file compilation.
    let rel = rel_str(root, file);
    let module = m
        .projects
        .iter()
        .filter(|p| rel == p.dir || rel.starts_with(&format!("{}/", p.dir)) || p.dir.is_empty())
        .max_by_key(|p| p.dir.len());
    match module {
        Some(project) if project.packaging != "pom" => {
            maven_launch_projects(root, m, &subdir(root, &project.dir), true)
        }
        _ => Vec::new(),
    }
}

/// Whether a menu build of `file` covers a Maven project outside the root. Maven decides about
/// these: their files aren't hashed and their class files aren't compared.
pub fn builds_outside(root: &Path, model: &BuildModel, file: Option<&Path>) -> bool {
    let projects = model.maven.as_ref().map(|m| menu_projects(root, m, file));
    projects.unwrap_or_default().iter().any(|p| Path::new(&p.dir).is_absolute())
}

/// Input fingerprint of one Maven module's menu build (#4078): its POM chain,
/// source and resource trees plus the launcher settings that shape the build.
/// `None` disables the module-scoped reuse (unresolved custom roots).
/// All filesystem work belongs on the caller's blocking thread.
pub(super) fn module_fingerprint(
    root: &Path,
    project: &maven::MavenProject,
    cancel: &CancellationToken,
) -> IdeResult<Option<LaunchFingerprint>> {
    let projects = [project];
    let Some(inputs) = maven::launch_inputs(root, &projects, None) else { return Ok(None) };
    let parameters =
        serde_json::to_string(&("module-build", &project.dir, &project.command, &project.options, &project.env))
            .map_err(|e| IdeError::internal(e.to_string()))?;
    Ok(Some(LaunchFingerprint { version: 2, parameters, files: scan_all(root, inputs, cancel)? }))
}

impl LaunchFingerprint {
    /// Whether an input inside the project was written after `since`: a build that started then may
    /// have read it before. What the build itself writes, below `target`, doesn't count.
    pub(crate) fn edited_since(&self, since: SystemTime) -> bool {
        self.files.iter().any(|(path, stamp)| {
            matches!(stamp, Some((_, modified, Some(_))) if *modified > since)
                && !path.components().any(|c| c.as_os_str() == "target")
        })
    }

    /// Whether any input was written after `since`, wherever it lives: unlike [`Self::edited_since`],
    /// no folder is assumed to hold only build outputs.
    pub(crate) fn any_edited_since(&self, since: SystemTime) -> bool {
        self.files.values().any(|stamp| matches!(stamp, Some((_, modified, _)) if *modified > since))
    }

    /// The fingerprint of `parameters` and the files under `inputs` (see [`scan_all`]).
    pub(crate) fn new(parameters: String, files: BTreeMap<PathBuf, Option<Stamp>>) -> Self {
        LaunchFingerprint { version: 2, parameters, files }
    }

    /// Whether an input path present in the previous fingerprint disappeared from the current one.
    pub fn has_removed_input(&self, current: &Self) -> bool {
        self.files.keys().any(|path| !current.files.contains_key(path))
    }

    /// The input files that exist; those inside the project are relative to it.
    pub(super) fn input_files(&self) -> impl Iterator<Item = &Path> {
        self.files.iter().filter(|(_, stamp)| stamp.is_some()).map(|(path, _)| path.as_path())
    }

    /// Folders (relative to the project) of the Maven projects whose POM is an input.
    pub(super) fn project_dirs(&self) -> impl Iterator<Item = &Path> {
        self.files
            .keys()
            .filter(|p| p.is_relative() && p.file_name().and_then(|n| n.to_str()).is_some_and(maven::pom_name_ok))
            .map(|pom| pom.parent().unwrap_or(Path::new("")))
    }

    /// Whether `current` holds the inputs of a build made from `self` whose classes are in
    /// `class_dirs`. A plugin that writes a resource again with the same bytes (Sass into
    /// `src/main/resources`) only advances its mtime, in the build and in the classpath probe
    /// after it. An edit undone while Maven ran looks the same, so the outputs must hold those
    /// bytes too; a source file has no such copy and always counts as changed.
    pub fn same_inputs(&self, current: &Self, root: &Path, class_dirs: &[PathBuf]) -> bool {
        self.version == current.version
            && self.parameters == current.parameters
            && self.files.len() == current.files.len()
            && self.files.iter().zip(&current.files).all(|((path, old), (current_path, new))| {
                path == current_path
                    && (old == new
                        || match (old, new) {
                            (Some((old_len, _, Some(old_hash))), Some((len, _, Some(hash)))) => {
                                old_len == len && old_hash == hash && copied_as_is(root, path, hash, class_dirs)
                            }
                            _ => false,
                        })
            })
    }

    /// Relative paths whose content changed while `(length, mtime)` stayed the same
    /// compared to `previous` (timestamp-preserving external edits, coarse-granularity
    /// filesystems). Timestamp-incremental builders (Maven, the Kotlin plugin) would
    /// skip these sources as "unchanged", so the rebuild the fingerprint triggers
    /// compiles nothing and the stale outputs get re-recorded as fresh. Callers
    /// re-stamp the returned paths before building. Inputs without a content hash
    /// (directories, files outside the project) are never reported.
    pub fn mtime_preserved_edits(&self, current: &Self) -> Vec<PathBuf> {
        let mut edits = Vec::new();
        for (path, current_stamp) in &current.files {
            let Some(current_stamp) = current_stamp else { continue };
            let Some(previous_stamp) = self.files.get(path).and_then(|stamp| stamp.as_ref()) else { continue };
            let (len, mtime, Some(current_hash)) = current_stamp else { continue };
            let (prev_len, prev_mtime, Some(prev_hash)) = previous_stamp else { continue };
            if current_hash != prev_hash && len == prev_len && mtime == prev_mtime {
                edits.push(path.clone());
            }
        }
        edits.sort();
        edits
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, rel: &str, value: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, value).unwrap();
    }

    fn fixture(root: &Path) -> BuildModel {
        write(
            root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version>
            <packaging>pom</packaging><modules><module>lib</module><module>app</module></modules></project>"#,
        );
        write(
            root,
            "lib/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>lib</artifactId><build><sourceDirectory>code</sourceDirectory><resources><resource><directory>conf</directory></resource></resources></build></project>"#,
        );
        write(
            root,
            "app/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>app</artifactId><dependencies><dependency><groupId>demo</groupId><artifactId>lib</artifactId><version>1</version></dependency></dependencies></project>"#,
        );
        write(root, "lib/src/main/kotlin/Channel.kt", "value");
        write(root, "app/src/main/resources/app.properties", "key=value");
        write(root, "lib/conf/custom.properties", "custom=value");
        write(root, "lib/code/Custom.java", "class Custom {}");
        BuildModel { maven: Some(maven::load(root)), ..Default::default() }
    }

    fn fingerprint(root: &Path, model: &BuildModel) -> Option<LaunchFingerprint> {
        launch_fingerprint(root, model, &root.join("app"), false, None, &CancellationToken::new()).unwrap()
    }

    #[test]
    fn unchanged_inputs_match_but_source_resource_pom_add_delete_and_mtime_invalidate() {
        for rel in [
            "lib/src/main/kotlin/Channel.kt",
            "app/src/main/resources/app.properties",
            "lib/conf/custom.properties",
            "lib/code/Custom.java",
            "app/pom.xml",
            "lib/pom.xml",
            "pom.xml",
            ".mvn/maven.config",
            "lib/src/main/groovy/New.groovy",
            "app/src/test/scala/Test.scala",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            let model = fixture(root);
            let before = fingerprint(root, &model);
            assert!(before.is_some());
            assert_eq!(before, fingerprint(root, &model), "unchanged {rel}");
            let serialized = serde_json::to_vec(&before).unwrap();
            assert_eq!(before, serde_json::from_slice(&serialized).unwrap());
            let value = if rel.ends_with("pom.xml") {
                format!("{}<!-- changed -->", fs::read_to_string(root.join(rel)).unwrap())
            } else {
                "changed input".to_owned()
            };
            write(root, rel, &value);
            let changed = fingerprint(root, &model);
            assert_ne!(before, changed, "changed/added {rel}");
            let file = fs::OpenOptions::new().write(true).open(root.join(rel)).unwrap();
            file.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(42)).unwrap();
            let touched = fingerprint(root, &model);
            assert_ne!(changed, touched, "mtime-only {rel}");
            fs::remove_file(root.join(rel)).unwrap();
            assert_ne!(touched, fingerprint(root, &model), "deleted {rel}");
        }
    }

    #[test]
    fn what_the_develocity_extension_writes_does_not_invalidate() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let before = fingerprint(root, &model);
        write(root, ".mvn/.develocity/develocity-workspace-id", "id");
        assert_eq!(before, fingerprint(root, &model));
    }

    #[test]
    fn a_resource_written_again_with_the_bytes_of_its_output_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let classes = [root.join("app/target/classes"), root.join("lib/target/classes")];
        write(root, "app/src/main/resources/static/site.css", "a {}");
        let before = fingerprint(root, &model).unwrap();
        let touch = |rel: &str, secs| {
            let file = fs::File::options().write(true).open(root.join(rel)).unwrap();
            file.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(secs)).unwrap();
        };
        let same = || before.same_inputs(&fingerprint(root, &model).unwrap(), root, &classes);
        assert!(same(), "nothing changed");

        touch("app/src/main/resources/static/site.css", 42);
        assert!(!same(), "no copy in the outputs");
        write(root, "app/target/classes/static/site.css", "b {}");
        assert!(!same(), "the outputs hold what an edit undone meanwhile left");
        write(root, "app/target/classes/static/site.css", "a {}");
        assert!(same());

        write(root, "app/target/classes/Custom.java", "class Custom {}");
        touch("lib/code/Custom.java", 42);
        assert!(!same(), "a source file was written again");
        write(root, "app/src/main/resources/static/site.css", "c {}");
        assert!(!same(), "a resource changed");
    }

    /// An external tool that keeps the byte length and the mtime (timestamp-preserving
    /// writes, coarse-granularity filesystems) still changes the content: the fingerprint
    /// must differ via the content hash, not via `(length, mtime)`.
    #[test]
    fn external_edit_preserving_length_and_mtime_still_invalidates() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let source = root.join("lib/src/main/kotlin/Channel.kt");
        let before = fingerprint(root, &model);
        assert!(before.is_some());
        let mtime = fs::metadata(&source).unwrap().modified().unwrap();
        // Same 5-byte length, different content.
        write(root, "lib/src/main/kotlin/Channel.kt", "valve");
        fs::File::options().write(true).open(&source).unwrap().set_modified(mtime).unwrap();
        let after = fingerprint(root, &model);
        assert_ne!(before, after, "a same-length, same-mtime content change must invalidate the fingerprint");
    }

    #[test]
    fn mtime_preserved_edits_only_reports_lying_timestamps() {
        fn stamp(len: u64, hash: &str) -> Option<Stamp> {
            Some((len, SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(42), Some(hash.into())))
        }
        fn prints(
            previous: BTreeMap<PathBuf, Option<Stamp>>,
            current: BTreeMap<PathBuf, Option<Stamp>>,
        ) -> Vec<PathBuf> {
            let previous = LaunchFingerprint { version: 2, parameters: String::new(), files: previous };
            let current = LaunchFingerprint { version: 2, parameters: String::new(), files: current };
            previous.mtime_preserved_edits(&current)
        }
        // Same length and mtime, different content: the builder would skip it.
        assert_eq!(
            prints([("a.java".into(), stamp(5, "old"))].into(), [("a.java".into(), stamp(5, "new"))].into()),
            vec![PathBuf::from("a.java")]
        );
        // A normal edit bumps the mtime: the builder already sees it.
        let mut touched = stamp(5, "new").unwrap();
        touched.1 += std::time::Duration::from_secs(1);
        assert!(
            prints([("a.java".into(), stamp(5, "old"))].into(), [("a.java".into(), Some(touched))].into()).is_empty()
        );
        // Added, deleted, and hash-less inputs (directories, files outside the
        // project) carry no comparable content: never reported.
        assert!(
            prints(
                [("gone.java".into(), stamp(5, "old")), ("dir".into(), None)].into(),
                [("new.java".into(), stamp(5, "new")), ("dir".into(), None)].into()
            )
            .is_empty()
        );
    }

    #[test]
    fn lying_source_is_found_against_a_real_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let source = root.join("lib/src/main/kotlin/Channel.kt");
        let before = fingerprint(root, &model).unwrap();
        let mtime = fs::metadata(&source).unwrap().modified().unwrap();
        // Same 5-byte length, different content, preserved mtime.
        write(root, "lib/src/main/kotlin/Channel.kt", "valve");
        fs::File::options().write(true).open(&source).unwrap().set_modified(mtime).unwrap();
        let after = fingerprint(root, &model).unwrap();
        assert_eq!(before.mtime_preserved_edits(&after), [PathBuf::from("lib/src/main/kotlin/Channel.kt")]);
        // A normal edit (mtime advances) needs no repair.
        write(root, "lib/src/main/kotlin/Channel.kt", "valve!");
        let normal = fingerprint(root, &model).unwrap();
        assert!(before.mtime_preserved_edits(&normal).is_empty());
    }

    #[test]
    fn profile_options_jdk_goal_and_wrapper_invalidate_without_using_class_outputs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut model = fixture(root);
        let before = fingerprint(root, &model);
        write(root, "lib/target/classes/Channel.class", "JDT stub");
        write(root, "app/target/classes/Main.class", "JDT stub");
        assert_eq!(before, fingerprint(root, &model));
        let mut previous = before.clone();
        for option in ["-Pdev", "-Pprod", "-DskipTests", "-o"] {
            model.maven.as_mut().unwrap().projects[0].options = vec![option.into()];
            let current = fingerprint(root, &model);
            assert_ne!(previous, current, "{option}");
            previous = current;
        }
        model.maven.as_mut().unwrap().projects[0].options.clear();
        model.maven.as_mut().unwrap().projects[0]
            .env
            .insert("JAVA_HOME".into(), root.join("jdk").to_string_lossy().into_owned());
        let jdk = fingerprint(root, &model);
        assert_ne!(before, jdk);
        write(root, "jdk/release", "JAVA_VERSION=21");
        assert_ne!(jdk, fingerprint(root, &model));
        model.maven.as_mut().unwrap().projects[0].env.clear();
        let test = launch_fingerprint(root, &model, &root.join("app"), true, None, &CancellationToken::new())
            .unwrap()
            .unwrap();
        assert_ne!(before, Some(test));
        write(root, "mvnw", "wrapper changed");
        assert_ne!(before, fingerprint(root, &model));
    }

    #[test]
    fn unresolved_roots_and_cancel_never_claim_up_to_date() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        write(
            root,
            "lib/pom.xml",
            "<project><artifactId>lib</artifactId><build><sourceDirectory>${unknown}/src</sourceDirectory></build></project>",
        );
        assert!(
            launch_fingerprint(root, &model, &root.join("app"), false, None, &CancellationToken::new())
                .unwrap()
                .is_none()
        );
        let model = fixture(root);
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(launch_fingerprint(root, &model, &root.join("app"), false, None, &cancel).is_err());
    }
    #[test]
    fn external_parent_and_selected_settings_files_invalidate() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        let repo = dir.path().join("repository");
        write(
            &repo,
            "demo/parent/1/parent-1.pom",
            "<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></project>",
        );
        write(
            &root,
            "pom.xml",
            "<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version><relativePath/></parent><artifactId>app</artifactId></project>",
        );
        let mut model = crate::load(&root, &root.join("cache"), Some(repo.clone()));
        let settings = dir.path().join("custom-settings.xml");
        fs::write(&settings, "<settings/>").unwrap();
        model.maven.as_mut().unwrap().projects[0].options = vec![
            "-s".into(),
            settings.to_string_lossy().into_owned(),
            format!("-Dmaven.repo.local={}", repo.display()),
        ];
        let get =
            || launch_fingerprint(&root, &model, &root, false, Some(repo.clone()), &CancellationToken::new()).unwrap();
        let before = get();
        assert!(before.is_some());
        write(
            &repo,
            "demo/parent/1/parent-1.pom",
            "<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version><!-- changed --></project>",
        );
        let parent = get();
        assert_ne!(before, parent);
        fs::write(settings, "<settings><activeProfiles><activeProfile>dev</activeProfile></activeProfiles></settings>")
            .unwrap();
        assert_ne!(parent, get());
    }
}
