//! Single-file Java compilation with `javac` for the Recompile action (#2476).
//!
//! A module build (`-pl … -am`) still walks every upstream module, and packaging
//! walks the whole reactor; compiling one file only needs that file's module
//! outputs plus its dependency classpath, which is much faster to assemble.
use super::*;
use crate::jbuild::{CompilerConfig, SourceSet};
use serde::{Deserialize, Serialize};
use std::fs;

// Older records include undeclared reactor test outputs even in runtime classpaths, record
// reactor modules a module only needs as `provided` (#9537), or lack system-scope jars of
// upstream reactor modules, or the jar of a module that only shades its dependencies (#13612).
// Version 5 could put excluded reactor outputs back on the launch classpath (#15667).
const CLASSPATH_CACHE_VERSION: u32 = 6;
const GRADLE_COMPILE_CP_INIT_SCRIPT: &str = include_str!("../gradle-compile-cp.init.gradle");

pub(super) fn is_java_file(file: &Path) -> IdeResult<String> {
    if file.extension().is_none_or(|ext| !ext.eq_ignore_ascii_case("java")) {
        return Err(IdeError::invalid("only Java sources can be compiled as a single file"));
    }
    if !file.is_file() {
        return Err(IdeError::not_found("no Java source found for single-file compilation"));
    }
    Ok(file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
}

pub(super) fn is_test_source(rel: &str) -> bool {
    let parts: Vec<&str> = rel.split(['/', '\\']).collect();
    parts.windows(2).any(|w| w == ["src", "test"])
}

pub(super) fn java_home_major(env: &BTreeMap<String, String>) -> Option<u32> {
    let home = env.get("JAVA_HOME").filter(|h| !h.trim().is_empty())?;
    let release = fs::read_to_string(Path::new(home).join("release")).ok()?;
    let value = release.lines().find_map(|l| l.trim().strip_prefix("JAVA_VERSION="))?;
    let value = value.trim().trim_matches(['"', '\'']);
    language_release(value)
}

/// `--release N` from JDK 9 on; older compilers only know `-source` / `-target`.
pub(super) fn release_args(level: Option<u32>, jdk_major: Option<u32>) -> Vec<String> {
    let Some(level) = level else { return Vec::new() };
    if jdk_major.is_none_or(|m| m >= 9) {
        vec!["--release".into(), level.to_string()]
    } else {
        vec!["-source".into(), format!("1.{level}"), "-target".into(), format!("1.{level}")]
    }
}

pub(super) fn join_classpath(entries: impl IntoIterator<Item = String>) -> String {
    let separator = if cfg!(windows) { ";" } else { ":" };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in entries {
        if !entry.is_empty() && seen.insert(entry.clone()) {
            out.push(entry);
        }
    }
    out.join(separator)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_javac_step(
    javac: &str,
    cwd: &Path,
    out_dir: &Path,
    classpath: &str,
    encoding: &str,
    sources: &[PathBuf],
    release: Vec<String>,
    proc_full: bool,
    extra: &[String],
    file: &Path,
    env: BTreeMap<String, String>,
) -> IdeResult<BuildStep> {
    fs::create_dir_all(out_dir)
        .map_err(|e| IdeError::internal(format!("cannot create {} ({e})", out_dir.display())))?;
    // Raw `javac` prints `path:line: error: …`, the same form Gradle forwards.
    let mut step = BuildStep::new(javac, &[], cwd, Format::Gradle);
    step.args.extend(["-encoding".into(), encoding.to_owned(), "-g".into()]);
    step.args.extend(["-d".into(), out_dir.to_string_lossy().into_owned()]);
    if !classpath.is_empty() {
        step.args.extend(["-cp".into(), classpath.to_owned()]);
    }
    // Classes of the module that were never built (or are older than their source) are read
    // from its sources; only `file` is written, so a test compile never puts main classes
    // into test-classes.
    if !sources.is_empty() {
        let separator = if cfg!(windows) { ";" } else { ":" };
        step.args.push("-sourcepath".into());
        step.args.push(sources.iter().map(|p| p.to_string_lossy()).collect::<Vec<_>>().join(separator));
        step.args.push("-implicit:none".into());
    }
    step.args.extend(release);
    if proc_full {
        // JDK 23+ disables implicit annotation processing; `-proc:full` re-enables it
        // (Lombok on the classpath, #13939).
        step.args.push("-proc:full".into());
    }
    step.args.extend(extra.iter().cloned());
    step.args.push(file.to_string_lossy().into_owned());
    step.env = env;
    step.mkdirs = vec![out_dir.to_path_buf()];
    Ok(step)
}

/// The last resolved dependency classpath for one module and scope. A fingerprint
/// permits reuse during a build; NoBuild also uses records without one.
#[derive(Debug, Deserialize, Serialize)]
struct CachedClasspath {
    version: u32,
    fingerprint: Option<LaunchFingerprint>,
    classpath: String,
}

/// A `.java` source and the module build that compiles it.
pub struct SingleFileTarget {
    /// Absolute module directory.
    pub module: PathBuf,
    /// The source is under `src/test`: compile to test classes with the test classpath.
    pub test: bool,
    /// Absolute `target/classes` (or `target/test-classes`).
    pub out_dir: PathBuf,
    /// Reactor root building the module (owns the Maven command and options).
    pub top: maven::MavenProject,
    /// `-pl` value of the module relative to the reactor root; empty when the
    /// module is the root itself.
    pub pl: String,
    /// `maven.compiler.release` (or equivalent) of the module's project.
    pub java_version: Option<u32>,
    /// `project.build.sourceEncoding` of the module's project, as the POM spells it.
    pub source_encoding: Option<String>,
}

/// Locates the linked Maven module owning a `.java` source file.
pub fn single_file_target(root: &Path, model: &BuildModel, file: &Path) -> IdeResult<SingleFileTarget> {
    is_java_file(file)?;
    let Some(m) = &model.maven else {
        return Err(IdeError::not_found("no linked Maven project found for module"));
    };
    // The innermost project whose directory contains the file owns it; the
    // aggregator root (`""`) is a prefix of everything, so take the longest match.
    let rel = rel_str(root, file);
    let project = m
        .projects
        .iter()
        .filter(|p| rel == p.dir || rel.starts_with(&format!("{}/", p.dir)) || p.dir.is_empty())
        .max_by_key(|p| p.dir.len())
        .ok_or_else(|| IdeError::not_found("no linked Maven project found for module"))?;
    if project.packaging == "pom" {
        // An aggregator owns no sources itself: a file that only matches it
        // belongs to no linked module.
        return Err(IdeError::not_found("no linked Maven project found for module"));
    }
    let module = subdir(root, &project.dir);
    let top = maven_reactor(m, &project.dir)
        .ok_or_else(|| IdeError::not_found("no linked Maven project found for module"))?;
    let pl = maven::module_selector(root, top, project).unwrap_or_default();
    // Test sources see the test classpath and compile into test classes.
    let test = is_test_source(&rel);
    let out_dir = module.join("target").join(if test { "test-classes" } else { "classes" });
    Ok(SingleFileTarget {
        module,
        test,
        out_dir,
        top: top.clone(),
        pl,
        java_version: project.java_version,
        source_encoding: project.source_encoding.clone(),
    })
}

/// The Maven reactor target for a launch module whose source file is not known yet.
fn module_target(root: &Path, model: &BuildModel, module: &Path, test: bool) -> IdeResult<SingleFileTarget> {
    let Some(m) = &model.maven else {
        return Err(IdeError::not_found("no linked Maven project found for module"));
    };
    let module = if module.is_absolute() { module.to_path_buf() } else { root.join(module) };
    let project = m
        .projects
        .iter()
        .find(|p| root.join(&p.dir) == module)
        .ok_or_else(|| IdeError::not_found("no linked Maven project found for module"))?;
    let top = maven_reactor(m, &project.dir)
        .ok_or_else(|| IdeError::not_found("no linked Maven reactor found for module"))?;
    let pl = maven::module_selector(root, top, project).unwrap_or_default();
    let out_dir = module.join("target").join(if test { "test-classes" } else { "classes" });
    Ok(SingleFileTarget {
        module,
        test,
        out_dir,
        top: top.clone(),
        pl,
        java_version: project.java_version,
        source_encoding: project.source_encoding.clone(),
    })
}

/// `javac` for the module: its `JAVA_HOME`, else `PATH`.
pub fn find_javac(env: &BTreeMap<String, String>) -> String {
    let home = env.get("JAVA_HOME").map(Path::new);
    let exe = if cfg!(windows) { "javac.exe" } else { "javac" };
    if let Some(javac) = home.map(|h| h.join("bin").join(exe)).filter(|p| p.is_file()) {
        return javac.to_string_lossy().into_owned();
    }
    exe.to_owned()
}

/// The module and the upstream reactor modules on its launch runtime classpath.
/// A `system`-scope dependency declared by any of them reaches that classpath.
fn launch_maven_projects<'a>(root: &Path, model: &'a BuildModel, module: &Path) -> Vec<&'a maven::MavenProject> {
    let Some(m) = &model.maven else { return Vec::new() };
    let module = if module.is_absolute() { module.to_path_buf() } else { root.join(module) };
    let mut projects: Vec<_> = maven_upstream_projects(root, m, &module, false, MavenTraversal::Runtime)
        .into_iter()
        .map(|(project, _, _)| project)
        .collect();
    if projects.is_empty() {
        projects.extend(m.projects.iter().find(|p| root.join(&p.dir) == module));
    }
    projects
}

/// Existing system-scope dependencies of this module and its upstream reactor modules.
/// Maven resolves these from their local files.
pub fn maven_system_classpath(root: &Path, model: &BuildModel, module: &Path) -> Vec<PathBuf> {
    launch_maven_projects(root, model, module)
        .iter()
        .flat_map(|p| &p.system_paths)
        .filter(|p| p.is_file())
        .cloned()
        .collect()
}

fn with_system_classpath(root: &Path, model: &BuildModel, module: &Path, classpath: String) -> String {
    let system = maven_system_classpath(root, model, module);
    if system.is_empty() {
        return classpath;
    }
    join_classpath(std::env::split_paths(&classpath).chain(system).map(|p| p.to_string_lossy().into_owned()))
}

/// Dependency classpath of the module: existing reactor class directories plus
/// `mvn dependency:build-classpath` (which resolves without compiling anything,
/// so `-am` stays cheap). Entries are platform-separated (`;` on Windows).
pub fn single_file_classpath(root: &Path, model: &BuildModel, target: &SingleFileTarget) -> IdeResult<String> {
    single_file_classpath_cancellable(root, model, target, &CancellationToken::new())
}

fn single_file_classpath_cancellable(
    root: &Path,
    model: &BuildModel,
    target: &SingleFileTarget,
    cancel: &CancellationToken,
) -> IdeResult<String> {
    let scope = if target.test { "test" } else { "compile" };
    classpath(root, model, target, scope, false, false, cancel)
}

/// Runtime (or test) dependency classpath for a launch module.
///
/// The Java language server runs on its own JDK, so its Maven model can select a
/// different JDK profile and dependency classifier than the project launch. Use the
/// same Maven process that builds the module instead.
#[allow(clippy::too_many_arguments)]
pub fn module_classpath(
    root: &Path,
    model: &BuildModel,
    module: &Path,
    test: bool,
    include_provided: bool,
    local_repo: Option<PathBuf>,
    cache: &Path,
    cancel: &ide_core::CancellationToken,
) -> IdeResult<String> {
    module_classpaths(root, model, &[module.to_path_buf()], test, include_provided, local_repo, cache, cancel)
}

/// Uses the last launch classpath, or probes dependencies without invoking the compile lifecycle.
pub fn module_classpath_without_build(
    root: &Path,
    model: &BuildModel,
    module: &Path,
    test: bool,
    include_provided: bool,
    cache: &Path,
    cancel: &CancellationToken,
) -> IdeResult<String> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let include_provided = include_provided && !test;
    let target = module_target(root, model, module, test)?;
    if let Some(path) = classpath_cache_path(root, cache, module, test, include_provided)
        && let Ok(bytes) = fs::read(path)
        && let Ok(cached) = serde_json::from_slice::<CachedClasspath>(&bytes)
        && cached.version == CLASSPATH_CACHE_VERSION
        && classpath_entries_exist(root, &cached.classpath)
    {
        return Ok(with_system_classpath(root, model, &target.module, cached.classpath));
    }
    classpath(root, model, &target, if test { "test" } else { "runtime" }, false, include_provided, cancel)
}

/// [`module_classpath`] of `modules[0]`. The other modules, launched together with it
/// (#3971), share its Maven probe when they have no cached classpath, which leaves
/// theirs cached for their own launches. `include_provided` adds the `provided` dependencies
/// to a runtime classpath (Spring Boot launches).
#[allow(clippy::too_many_arguments)]
pub fn module_classpaths(
    root: &Path,
    model: &BuildModel,
    modules: &[PathBuf],
    test: bool,
    include_provided: bool,
    local_repo: Option<PathBuf>,
    cache: &Path,
    cancel: &ide_core::CancellationToken,
) -> IdeResult<String> {
    let include_provided = include_provided && !test;
    let mut probes: Vec<Probe> = Vec::new();
    for (i, module) in modules.iter().enumerate() {
        let target = match module_target(root, model, module, test) {
            Ok(target) => target,
            Err(e) if i == 0 => return Err(e),
            Err(_) => continue,
        };
        if i > 0 && (target.top.dir != probes[0].0.top.dir || probes.iter().any(|p| p.0.module == target.module)) {
            continue;
        }
        let fingerprint = launch_fingerprint(root, model, &target.module, test, local_repo.clone(), cancel)?;
        let cache_path = classpath_cache_path(root, cache, &target.module, test, include_provided);
        if let (Some(fingerprint), Some(path)) = (&fingerprint, &cache_path)
            && let Ok(bytes) = fs::read(path)
            && let Ok(cached) = serde_json::from_slice::<CachedClasspath>(&bytes)
            && cached.version == CLASSPATH_CACHE_VERSION
            && classpath_entries_exist(root, &cached.classpath)
            // The class path starts with the output folders of the reactor's modules.
            && cached.fingerprint.as_ref().is_some_and(|recorded| {
                let dirs: Vec<PathBuf> = std::env::split_paths(&cached.classpath).filter(|p| p.is_dir()).collect();
                recorded.same_inputs(fingerprint, root, &dirs)
            })
        {
            if i == 0 {
                return Ok(with_system_classpath(root, model, &target.module, cached.classpath));
            }
            continue;
        }
        probes.push(Probe(target, fingerprint, cache_path));
    }
    let scope = if test { "test" } else { "runtime" };
    let targets: Vec<&SingleFileTarget> = probes.iter().map(|p| &p.0).collect();
    let classpaths = match classpaths(root, model, &targets, scope, true, include_provided, cancel) {
        Ok(classpaths) => classpaths,
        // Another module's failure must not cost this launch its own probe.
        Err(_) if targets.len() > 1 && !cancel.is_cancelled() => {
            classpaths(root, model, &targets[..1], scope, true, include_provided, cancel)?
        }
        Err(e) => return Err(e),
    };
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    for (Probe(target, fingerprint, cache_path), classpath) in probes.into_iter().zip(&classpaths) {
        if let Some(path) = cache_path {
            let open = model.maven.as_ref().is_some_and(|m| super::reactor_used_open_parent(m, &target.top));
            let fingerprint = fingerprint.filter(|_| !open);
            let cached =
                CachedClasspath { version: CLASSPATH_CACHE_VERSION, fingerprint, classpath: classpath.clone() };
            if let Err(error) = cache_classpath(&path, &cached) {
                tracing::debug!(path = %path.display(), %error, "Cannot cache the Java launch classpath");
            }
        }
    }
    Ok(with_system_classpath(root, model, &modules[0], classpaths.into_iter().next().unwrap()))
}

/// A module whose classpath the Maven probe resolves, with its cache key and file.
struct Probe(SingleFileTarget, Option<LaunchFingerprint>, Option<PathBuf>);

/// One cache file per module and scope. Mirroring the module path keeps nested
/// modules and their different dependency scopes from overwriting each other.
fn classpath_cache_path(
    root: &Path,
    cache: &Path,
    module: &Path,
    test: bool,
    include_provided: bool,
) -> Option<PathBuf> {
    let relative = module.strip_prefix(root).ok()?;
    let mut path = cache.join("java-launch/classpaths");
    path.push(if relative.as_os_str().is_empty() { Path::new("_root") } else { relative });
    path.push(match (test, include_provided) {
        (true, _) => "test.json",
        (false, false) => "runtime.json",
        (false, true) => "runtime-provided.json",
    });
    Some(path)
}

/// Best-effort cache persistence. A failed write only costs one later Maven
/// probe, so the launch still succeeds even when the cache directory is unusable.
fn cache_classpath(path: &Path, cached: &CachedClasspath) -> IdeResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, serde_json::to_vec(cached).map_err(|e| IdeError::internal(e.to_string()))?)?;
    Ok(())
}

/// A cache entry stays valid while every file exists. Maven also emits reactor
/// output directories for modules with no classes, which may legitimately never be
/// created; the launch snapshot already supplies the module's classes in that case.
fn classpath_entries_exist(root: &Path, classpath: &str) -> bool {
    // Temp directories on macOS are commonly reached through `/var`, while Maven
    // reports the canonical `/private/var` path. Compare against both spellings.
    let canonical_root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    std::env::split_paths(classpath).all(|entry| {
        entry.exists()
            || ((entry.starts_with(root) || entry.starts_with(&canonical_root))
                && (entry.ends_with(Path::new("target/classes")) || entry.ends_with(Path::new("target/test-classes"))))
    })
}

fn classpath(
    root: &Path,
    model: &BuildModel,
    target: &SingleFileTarget,
    scope: &str,
    compile_first: bool,
    include_provided: bool,
    cancel: &CancellationToken,
) -> IdeResult<String> {
    let classpath = classpaths(root, model, &[target], scope, compile_first, include_provided, cancel)?.pop().unwrap();
    Ok(with_system_classpath(root, model, &target.module, classpath))
}

/// The classpath of each of `targets` (modules of one reactor) from one Maven probe, or two
/// when only Maven can tell their system-scope jars.
fn classpaths(
    root: &Path,
    model: &BuildModel,
    targets: &[&SingleFileTarget],
    scope: &str,
    compile_first: bool,
    include_provided: bool,
    cancel: &CancellationToken,
) -> IdeResult<Vec<String>> {
    let probe = run_probe(root, model, targets, scope, compile_first, cancel)?;
    let provided = include_provided && scope == "runtime";
    let mut classpaths: Vec<String> = targets
        .iter()
        .map(|target| target_classpath(root, model, target, scope, provided, &probe, cancel))
        .collect::<IdeResult<_>>()?;
    // Maven's runtime scope leaves provided dependencies out, as an embedded servlet container
    // declared `provided` in a war project. The compile scope has them, so append what it adds.
    // A failed compile probe must not cost the launch the classpath the runtime probe already
    // resolved (#11244): the run still starts, only without the `provided` additions.
    if provided {
        let probe = run_probe(root, model, targets, "compile", compile_first, cancel);
        if let Ok(probe) = probe {
            for (target, classpath) in targets.iter().zip(&mut classpaths) {
                let mut entries: Vec<String> =
                    std::env::split_paths(classpath.as_str()).map(|p| p.to_string_lossy().into_owned()).collect();
                let known = entries.len();
                match probe_entries(target, &probe) {
                    Ok(entries_from_probe) => {
                        for entry in entries_from_probe {
                            if !entries.contains(&entry) {
                                entries.push(entry);
                            }
                        }
                    }
                    Err(error) => tracing::debug!(%error, "Cannot read the compile probe's classpath entries"),
                }
                if entries.len() > known {
                    *classpath = join_classpath(entries);
                }
            }
        } else {
            tracing::debug!(
                error = %probe.unwrap_err(),
                "The compile probe for the provided dependencies failed; running without them"
            );
        }
    }
    // Maven's runtime scope leaves system-scope dependencies out; its other scopes have them
    // (the compile probe above already added them).
    if scope == "runtime" && !provided {
        let needs_maven = |target: &SingleFileTarget| {
            launch_maven_projects(root, model, &target.module).iter().any(|p| p.maven_system_paths)
        };
        let (indices, system): (Vec<usize>, Vec<&SingleFileTarget>) =
            targets.iter().copied().enumerate().filter(|(_, target)| needs_maven(target)).unzip();
        if !system.is_empty() {
            let probe = run_probe(root, model, &system, "system", compile_first, cancel)?;
            for (i, target) in indices.into_iter().zip(system) {
                let entries = probe_entries(target, &probe)?;
                classpaths[i] = join_classpath(
                    std::env::split_paths(&classpaths[i]).map(|p| p.to_string_lossy().into_owned()).chain(entries),
                );
            }
        }
    }
    Ok(classpaths)
}

/// Runs `dependency:build-classpath` for `targets`; returns the file, relative to each
/// module, it wrote that module's dependencies of `scope` to.
fn run_probe(
    root: &Path,
    model: &BuildModel,
    targets: &[&SingleFileTarget],
    scope: &str,
    compile_first: bool,
    cancel: &CancellationToken,
) -> IdeResult<String> {
    let top = &targets[0].top;
    // Each module writes its own result. Concurrent probes for different scopes need distinct files.
    let probe = match top.pom_args() {
        Some(_) => format!("target/ide-{scope}-{}-cp.txt", top.reactor_cache_key()),
        None => format!("target/ide-{scope}-cp.txt"),
    };
    let mut args = vec!["-B", "-Dstyle.color=never", maven::LOCAL_REPO_TRACKING_ARG];
    args.extend(top.pom_args().into_iter().flatten());
    args.extend(top.options.iter().map(String::as_str));
    // The reactor root among them builds every module.
    let selection = if targets.iter().any(|t| t.pl.is_empty()) {
        String::new()
    } else {
        let mut pl: Vec<&str> = targets.iter().map(|t| t.pl.as_str()).collect();
        pl.sort();
        pl.dedup();
        pl.join(",")
    };
    if !selection.is_empty() {
        args.extend(["-pl", selection.as_str(), "-am"]);
    }
    let output_arg = format!("-Dmdep.outputFile={probe}");
    let scope_arg = format!("-DincludeScope={scope}");
    // The dependency plugin needs the reactor outputs in this Maven session too.
    if compile_first {
        args.push("compile");
    }
    let build_classpath = maven::plugin_goal(
        "dependency:build-classpath",
        maven::local_repository_for(&top.options).as_deref(),
        maven::maven_version(&top.command),
    );
    args.extend([build_classpath.as_str(), output_arg.as_str(), scope_arg.as_str(), "-q"]);
    let top_dir = subdir(root, &top.dir);
    let mut step = maven_build_step(&top.command, &args, &top_dir);
    step.env = top.env.clone();
    if let Some(m) = &model.maven {
        offer_local_parents(m, top, &mut step)?;
        super::linked::enable_if_linked(&mut step)?;
    }
    if compile_first && targets.iter().any(|target| has_reactor_test_jar(root, model, &target.module)) {
        add_test_jar_extension(&mut step)?;
    }
    if compile_first && model.maven.as_ref().is_some_and(|m| has_shaded_module(root, m, top)) {
        add_shaded_jars(&mut step)?;
    }
    let out =
        process::run_bounded(&step.program, &step.args, &step.cwd, &step.env, cancel, |_, _| {}).map_err(|e| {
            if e.kind == ide_core::error::ErrorKind::Cancelled {
                e
            } else {
                IdeError::internal(format!("cannot resolve the compile classpath: {}", e.message))
            }
        })?;
    if !out.success {
        // Maven reports reactor/dependency failures on stdout, not only stderr.
        let tail: Vec<&str> = out.text.lines().filter(|l| !l.trim().is_empty()).collect();
        let tail = tail.iter().rev().take(5).rev().cloned().collect::<Vec<_>>().join("\n");
        return Err(IdeError::internal(format!("cannot resolve the compile classpath:\n{tail}")));
    }
    Ok(probe)
}

// Maven can configure a different output directory in each POM. Ask the selected
// project rather than using a sibling pom.xml's target/classes during delegated builds.
fn alternate_output_dir(
    root: &Path,
    model: &maven::MavenModel,
    top: &maven::MavenProject,
    project: &maven::MavenProject,
    expression: &str,
    cancel: &CancellationToken,
) -> IdeResult<PathBuf> {
    let output = tempfile::NamedTempFile::new()?;
    let pom = root.join(&project.pom);
    let dir = subdir(root, &project.dir);
    let goal = maven::plugin_goal(
        "help:evaluate",
        maven::local_repository_for(&top.options).as_deref(),
        maven::maven_version(&top.command),
    );
    let property = format!("-Dexpression={expression}");
    let destination = format!("-Doutput={}", output.path().display());
    let mut args = vec!["-B", "-q", "-f", pom.to_str().ok_or_else(|| IdeError::invalid("Invalid Maven POM path"))?];
    args.extend(top.options.iter().map(String::as_str));
    args.extend([goal.as_str(), property.as_str(), destination.as_str()]);
    let mut step = maven_build_step(&top.command, &args, &dir);
    step.env = top.env.clone();
    offer_local_parents(model, top, &mut step)?;
    let result = process::run_bounded(&step.program, &step.args, &step.cwd, &step.env, cancel, |_, _| {})?;
    let value = fs::read_to_string(output.path())?;
    let path = PathBuf::from(value.trim());
    if !result.success || !path.is_absolute() {
        return Err(IdeError::internal(format!("Cannot resolve {expression} in {}", pom.display())));
    }
    Ok(path)
}

/// The classpath of `target` after a probe: its reactor class directories, then
/// the dependencies Maven wrote to the module's probe file.
fn target_classpath(
    root: &Path,
    model: &BuildModel,
    target: &SingleFileTarget,
    scope: &str,
    include_provided: bool,
    probe: &str,
    cancel: &CancellationToken,
) -> IdeResult<String> {
    let mut entries: Vec<String> = Vec::new();
    let alternate = target.top.pom_args().is_some();
    if !alternate {
        // The module's own classes come first.
        let own: &[&str] = if target.test { &["target/test-classes", "target/classes"] } else { &["target/classes"] };
        for out in own {
            let path = target.module.join(out);
            if path.is_dir() {
                entries.push(path.to_string_lossy().into_owned());
            }
        }
    }
    if let Some(m) = &model.maven {
        // Reactor classes shadow installed artifacts. Runtime scope leaves provided dependencies out.
        let projects = if scope == "runtime" && !include_provided {
            maven_classpath_projects(root, m, &target.module, target.test)
        } else {
            maven_class_projects(root, m, &target.module, target.test, false)
        };
        for project in projects {
            let dir = subdir(root, &project.dir);
            if !alternate && dir == target.module {
                continue;
            }
            if alternate && target.test && dir == target.module {
                let path =
                    alternate_output_dir(root, m, &target.top, project, "project.build.testOutputDirectory", cancel)?;
                if path.is_dir() {
                    entries.push(path.to_string_lossy().into_owned());
                }
            }
            // A dependency's tests are not exported with its main artifact. Any explicitly
            // declared test artifact is supplied by Maven's resolved classpath below.
            let path = if alternate {
                alternate_output_dir(root, m, &target.top, project, "project.build.outputDirectory", cancel)?
            } else {
                dir.join("target/classes")
            };
            if path.is_dir() {
                entries.push(path.to_string_lossy().into_owned());
            }
        }
    }
    entries.extend(probe_entries(target, probe)?);
    Ok(join_classpath(entries))
}

/// The classpath entries a probe wrote for `target`.
fn probe_entries(target: &SingleFileTarget, probe: &str) -> IdeResult<Vec<String>> {
    // With `-am` every visited module writes its own file; only this module's counts.
    let cp_file = target.module.join(probe);
    let content = fs::read_to_string(&cp_file).map_err(|e| {
        IdeError::internal(format!("cannot resolve the compile classpath: {} ({e})", cp_file.display()))
    })?;
    let separator = if cfg!(windows) { ';' } else { ':' };
    Ok(content.split([separator, '\n', '\r']).map(str::trim).filter(|e| !e.is_empty()).map(str::to_owned).collect())
}

/// The `javac` step compiling `file` into `target`'s output directory.
pub fn javac_step(target: &SingleFileTarget, file: &Path, classpath: &str, javac: &str) -> IdeResult<BuildStep> {
    let sources = source_roots(target);
    let release = release_args(target.java_version, java_home_major(&target.top.env));
    build_javac_step(
        javac,
        &target.module,
        &target.out_dir,
        classpath,
        target.source_encoding.as_deref().unwrap_or("UTF-8"),
        &sources,
        release,
        java_home_major(&target.top.env).is_some_and(|m| m >= 23),
        &[],
        file,
        target.top.env.clone(),
    )
}

/// The module's Java source folders that exist, generated ones included; test sources see
/// the main ones too.
fn source_roots(target: &SingleFileTarget) -> Vec<PathBuf> {
    let scopes: &[(&str, &str)] = if target.test {
        &[("src/test/java", "target/generated-test-sources"), ("src/main/java", "target/generated-sources")]
    } else {
        &[("src/main/java", "target/generated-sources")]
    };
    let mut roots = Vec::new();
    for (src, generated) in scopes {
        roots.push(target.module.join(src));
        let generated = target.module.join(generated);
        let mut dirs: Vec<PathBuf> =
            fs::read_dir(&generated).into_iter().flatten().flatten().map(|d| d.path()).filter(|p| p.is_dir()).collect();
        dirs.sort();
        roots.extend(dirs);
    }
    roots.retain(|p| p.is_dir());
    roots
}

/// Resolves the classpath and plans the `javac` invocation for one Java source.
pub fn compile_file_plan(root: &Path, model: &BuildModel, file: &Path) -> IdeResult<BuildPlan> {
    compile_file_plan_cancellable(root, model, file, "UTF-8", &CancellationToken::new())
}

/// Cancellable [`compile_file_plan`].
pub fn compile_file_plan_cancellable(
    root: &Path,
    model: &BuildModel,
    file: &Path,
    fallback_encoding: &str,
    cancel: &CancellationToken,
) -> IdeResult<BuildPlan> {
    let mut target = single_file_target(root, model, file)?;
    target.source_encoding.get_or_insert_with(|| fallback_encoding.to_owned());
    let classpath = single_file_classpath_cancellable(root, model, &target, cancel)?;
    let javac = find_javac(&target.top.env);
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(BuildPlan {
        system: BuildSystem::Maven,
        title: format!("Compile {name}"),
        steps: vec![javac_step(&target, file, &classpath, &javac)?],
    })
}

fn gradle_for_file<'a>(
    root: &Path,
    model: &'a BuildModel,
    file: &Path,
) -> Option<(&'a crate::GradleModel, &'a crate::GradleProject, PathBuf)> {
    let file = normalize(file);
    let file_ref = &file;
    model
        .gradle
        .iter()
        .flat_map(|g| {
            let g_dir = normalize(&subdir(root, &g.dir));
            let g_depth = g_dir.components().count();
            g.projects.iter().filter_map(move |p| {
                let p_dir = normalize(&subdir(root, &p.dir));
                file_ref.starts_with(&p_dir).then_some((g, p, p_dir, g_depth))
            })
        })
        .max_by_key(|(_, _, p_dir, g_depth)| (p_dir.components().count(), *g_depth))
        .map(|(g, p, p_dir, _)| (g, p, p_dir))
}

/// Whether `file` lies inside a linked Gradle project of `model`.
pub fn has_gradle_file_target(root: &Path, model: &BuildModel, file: &Path) -> bool {
    gradle_for_file(root, model, file).is_some()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GradleCompileCp {
    out_dir: Option<String>,
    #[serde(default)]
    classpath: Vec<String>,
    #[serde(default)]
    src_dirs: Vec<String>,
    encoding: Option<String>,
    release: Option<u32>,
}

/// The dependencies Gradle compiles the Java sources (or tests) of `project` with, and what else a
/// single-file compile needs to know.
fn gradle_compile_cp(
    root: &Path,
    gradle: &crate::gradle::GradleModel,
    project: &crate::gradle::GradleProject,
    test: bool,
    cache: &Path,
    cancel: &CancellationToken,
) -> IdeResult<GradleCompileCp> {
    let scope = if test { "test" } else { "main" };
    fs::create_dir_all(cache)?;
    let gradle_dir = subdir(root, &gradle.dir);
    // `per_project`: the build enables Isolated Projects and keeps it, with the configuration cache.
    let attempt = |per_project: bool| {
        let extra = if per_project { crate::gradle::CANONICAL_PATHS_SCRIPT } else { "" };
        // Apart: a probe of another build in the project may be reading the other version.
        let name = if per_project { "gradle-compile-cp-isolated.init.gradle" } else { "gradle-compile-cp.init.gradle" };
        let init_script = cache.join(name);
        fs::write(&init_script, format!("{GRADLE_COMPILE_CP_INIT_SCRIPT}{extra}"))?;
        let mut args: Vec<String> = vec!["--console=plain".into(), "-q".into()];
        if per_project {
            args.push(crate::gradle::ISOLATED_PROJECTS_ARG.into());
        } else {
            args.extend(crate::gradle::NO_CONFIGURATION_CACHE.map(String::from));
            args.extend(crate::gradle::no_isolated_projects(&gradle_dir, &gradle.env));
        }
        args.extend([
            "--init-script".into(),
            init_script.to_string_lossy().into_owned(),
            format!("-Popenidea.target={}", project.path),
            format!("-Popenidea.scope={scope}"),
            // Without the configuration cache the script reports while it configures the build.
            // By name: Gradle 8.5 configures only the root project for `:openideaCompileCp`.
            if per_project { "openideaCompileCp" } else { "help" }.into(),
        ]);
        let mut reported: Option<String> = None;
        let out = process::run_bounded(&gradle.command, &args, &gradle_dir, &gradle.env, cancel, |_, line| {
            if let Some(json) = line.strip_prefix("@openidea-compile-cp\t") {
                reported = Some(json.to_owned());
            }
        })
        .map_err(|e| {
            if e.kind == ide_core::error::ErrorKind::Cancelled {
                e
            } else {
                IdeError::internal(format!("cannot resolve the compile classpath: {}", e.message))
            }
        })?;
        IdeResult::Ok((out, reported))
    };
    let isolated = crate::gradle::enables_isolated_projects(&gradle_dir, &gradle.env)
        && !crate::sync::isolated_projects_failed(root, cache, gradle);
    let (mut out, mut reported) = attempt(isolated)?;
    // No report with Isolated Projects kept (a Gradle too old for the script, a root project with a
    // task of that name, a violation of its own): probe with Isolated Projects off, as before.
    if isolated && (!out.success || reported.is_none()) {
        (out, reported) = attempt(false)?;
    }
    if !out.success {
        let tail: Vec<&str> = out.text.lines().filter(|l| !l.trim().is_empty()).collect();
        let tail = tail.iter().rev().take(5).rev().cloned().collect::<Vec<_>>().join("\n");
        return Err(IdeError::internal(format!("cannot resolve the compile classpath:\n{tail}")));
    }
    let json = reported.ok_or_else(|| {
        IdeError::internal(format!(
            "cannot resolve the compile classpath: Gradle did not report source set '{scope}' for {}",
            project.path
        ))
    })?;
    serde_json::from_str(&json).map_err(|e| IdeError::internal(format!("cannot parse Gradle compile classpath: {e}")))
}

/// The main (or test) source set of the Gradle module at `module` as Gradle configures it: its source
/// folders, encoding and compile classpath, `compileOnly` dependencies included.
pub fn gradle_source_set(
    root: &Path,
    model: &BuildModel,
    module: &Path,
    test: bool,
    cache: &Path,
    cancel: &CancellationToken,
) -> IdeResult<SourceSet> {
    let (gradle, project, _) = gradle_for_file(root, model, module)
        .ok_or_else(|| IdeError::not_found("no linked Gradle project found for module"))?;
    let cp = gradle_compile_cp(root, gradle, project, test, cache, cancel)?;
    Ok(SourceSet {
        source_roots: cp.src_dirs.into_iter().map(PathBuf::from).collect(),
        classpath: cp.classpath.into_iter().map(PathBuf::from).collect(),
        compiler: Some(CompilerConfig { encoding: cp.encoding, ..Default::default() }),
        ..Default::default()
    })
}

/// Resolves the compile classpath from Gradle and plans a single-file `javac` step.
pub fn gradle_compile_file_plan(
    root: &Path,
    model: &BuildModel,
    file: &Path,
    encoding: &str,
    cache: &Path,
    cancel: &CancellationToken,
) -> IdeResult<BuildPlan> {
    let name = is_java_file(file)?;
    let (gradle, project, module_dir) = gradle_for_file(root, model, file)
        .ok_or_else(|| IdeError::not_found("no linked Gradle project found for file"))?;
    let rel = rel_str(&module_dir, file);
    let test = is_test_source(&rel);
    let scope = if test { "test" } else { "main" };
    let cp = gradle_compile_cp(root, gradle, project, test, cache, cancel)?;

    let out_dir = cp
        .out_dir
        .filter(|d| !d.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| module_dir.join("build/classes/java").join(scope));
    let mut cp_entries: Vec<String> = Vec::new();
    if out_dir.is_dir() {
        cp_entries.push(out_dir.to_string_lossy().into_owned());
    }
    if test {
        let main_out = module_dir.join("build/classes/java/main");
        if main_out.is_dir() {
            cp_entries.push(main_out.to_string_lossy().into_owned());
        }
    }
    for sibling in &gradle.projects {
        let sibling_dir = subdir(root, &sibling.dir);
        if sibling_dir == module_dir {
            continue;
        }
        let classes = sibling_dir.join("build/classes/java/main");
        if classes.is_dir() {
            cp_entries.push(classes.to_string_lossy().into_owned());
        }
    }
    cp_entries.extend(cp.classpath);
    let classpath = join_classpath(cp_entries);

    let mut sources: Vec<PathBuf> = cp.src_dirs.into_iter().map(PathBuf::from).filter(|p| p.is_dir()).collect();
    if sources.is_empty() {
        let fallback: &[&str] = if test { &["src/test/java", "src/main/java"] } else { &["src/main/java"] };
        sources.extend(fallback.iter().map(|s| module_dir.join(s)).filter(|p| p.is_dir()));
    }
    let javac = find_javac(&gradle.env);
    let release = release_args(cp.release.or(gradle.java_version), java_home_major(&gradle.env));
    let step = build_javac_step(
        &javac,
        &module_dir,
        &out_dir,
        &classpath,
        cp.encoding.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(encoding),
        &sources,
        release,
        java_home_major(&gradle.env).is_some_and(|m| m >= 23),
        &[],
        file,
        gradle.env.clone(),
    )?;
    Ok(BuildPlan { system: BuildSystem::Gradle, title: format!("Compile {name}"), steps: vec![step] })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn probe_script(body: &str) -> String {
        [
            r#"#!/bin/sh
for arg in "$@"; do
    case "$arg" in -Dmdep.outputFile=*) probe="${arg#*=}";; esac
done
"#,
            body,
        ]
        .concat()
    }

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
            <packaging>pom</packaging><modules><module>shared</module><module>lib</module><module>app</module></modules></project>"#,
        );
        write(
            root,
            "lib/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>lib</artifactId><dependencies><dependency><groupId>demo</groupId><artifactId>shared</artifactId><version>1</version></dependency></dependencies></project>"#,
        );
        write(
            root,
            "shared/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>shared</artifactId></project>"#,
        );
        write(
            root,
            "app/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>app</artifactId><dependencies><dependency><groupId>demo</groupId><artifactId>lib</artifactId><version>1</version></dependency></dependencies></project>"#,
        );
        write(root, "app/src/main/java/demo/Main.java", "class Main {}");
        write(root, "app/src/test/java/demo/MainTest.java", "class MainTest {}");
        write(root, "lib/target/classes/Lib.class", "built");
        write(root, "shared/target/classes/Shared.class", "built");
        crate::load(root, &root.join("cache"), None)
    }

    #[test]
    fn spring_boot_classpath_honors_managed_exclusions_even_with_provided_scope() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        fixture(&root);
        let pom = fs::read_to_string(root.join("app/pom.xml")).unwrap();
        let managed = "<dependencyManagement><dependencies><dependency><groupId>demo</groupId>\
            <artifactId>lib</artifactId><version>1</version><exclusions><exclusion><groupId>*</groupId>\
            <artifactId>shared</artifactId></exclusion></exclusions></dependency></dependencies></dependencyManagement>";
        write(&root, "app/pom.xml", &pom.replace("</project>", &format!("{managed}</project>")));
        write(&root, "app/target/ide-runtime-cp.txt", "");
        let model = crate::load(&root, &root.join("cache"), None);
        let target = module_target(&root, &model, &root.join("app"), false).unwrap();
        let cp = target_classpath(
            &root,
            &model,
            &target,
            "runtime",
            true,
            "target/ide-runtime-cp.txt",
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(std::env::split_paths(&cp).collect::<Vec<_>>(), [root.join("lib/target/classes")]);
    }

    #[test]
    fn target_finds_the_owning_module_and_the_test_scope() {
        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        let model = fixture(root);
        let main = single_file_target(root, &model, &root.join("app/src/main/java/demo/Main.java")).unwrap();
        assert_eq!(main.module, root.join("app"));
        assert!(!main.test);
        assert_eq!(main.out_dir, root.join("app/target/classes"));
        let test = single_file_target(root, &model, &root.join("app/src/test/java/demo/MainTest.java")).unwrap();
        assert!(test.test);
        assert_eq!(test.out_dir, root.join("app/target/test-classes"));
    }

    #[test]
    fn javac_reads_sources_in_the_encoding_of_the_module_pom() {
        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        fixture(root);
        write(
            root,
            "app/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>app</artifactId>
            <properties><project.build.sourceEncoding>ISO-8859-15</project.build.sourceEncoding></properties></project>"#,
        );
        let model = crate::load(root, &root.join("cache"), None);
        let file = root.join("app/src/main/java/demo/Main.java");
        let target = single_file_target(root, &model, &file).unwrap();
        let step = javac_step(&target, &file, "", "javac").unwrap();
        let at = step.args.iter().position(|a| a == "-encoding").expect("an -encoding");
        assert_eq!(step.args[at + 1], "ISO-8859-15");
        assert_eq!(target.source_encoding.as_deref(), Some("ISO-8859-15"));
    }

    #[test]
    fn target_rejects_non_java_missing_and_unlinked_files() {
        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        let model = fixture(root);
        write(root, "app/pom.xml", "<project/>");
        assert!(single_file_target(root, &model, &root.join("app/pom.xml")).is_err());
        assert!(single_file_target(root, &model, &root.join("app/src/main/java/demo/Missing.java")).is_err());
        write(root, "other/Main.java", "class Main {}");
        assert!(single_file_target(root, &model, &root.join("other/Main.java")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn pom_launch_resolves_dependencies_without_compiling_for_no_build() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        fixture(&root);
        let pom = fs::read_to_string(root.join("app/pom.xml")).unwrap();
        write(
            &root,
            "app/pom.xml",
            &pom.replace("<artifactId>app</artifactId>", "<artifactId>app</artifactId><packaging>pom</packaging>"),
        );
        let script = root.join("mvnw");
        write(
            &root,
            "mvnw",
            &probe_script(
                "printf '%s\\n' \"$@\" > args.txt\nmkdir -p app/target\nprintf '/repo/runtime.jar' > \"app/$probe\"\n",
            ),
        );
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let model = crate::load(&root, &root.join("cache"), None);
        let cancel = CancellationToken::new();
        let cp = module_classpath_without_build(
            &root,
            &model,
            &root.join("app"),
            false,
            false,
            &root.join("cache"),
            &cancel,
        )
        .unwrap();
        let paths: Vec<_> = std::env::split_paths(&cp).collect();
        assert!(paths.contains(&root.join("lib/target/classes")), "{cp}");
        assert!(paths.contains(&root.join("shared/target/classes")), "{cp}");
        assert!(paths.contains(&PathBuf::from("/repo/runtime.jar")), "{cp}");
        assert!(!paths.contains(&root.join("app/target/classes")), "{cp}");
        let args = fs::read_to_string(root.join("args.txt")).unwrap();
        assert!(!args.lines().any(|a| matches!(a, "compile" | "package" | "test-compile")), "{args}");
        assert!(args.lines().any(|a| a == "-DincludeScope=runtime"), "{args}");

        module_classpath(&root, &model, &root.join("app"), false, false, None, &root.join("cache"), &cancel).unwrap();
        let args = fs::read_to_string(root.join("args.txt")).unwrap();
        assert!(args.lines().any(|a| a == "compile"), "{args}");

        // The dependency plugin resolves test artifacts even when it only prints the runtime scope.
        let pom = fs::read_to_string(root.join("lib/pom.xml")).unwrap();
        write(
            &root,
            "lib/pom.xml",
            &pom.replace("</dependency>", "<type>test-jar</type><scope>test</scope></dependency>"),
        );
        let model = crate::load(&root, &root.join("cache"), None);
        module_classpath_without_build(&root, &model, &root.join("app"), false, false, &root.join("fresh"), &cancel)
            .unwrap();
        let args = fs::read_to_string(root.join("args.txt")).unwrap();
        assert!(!args.lines().any(|a| a == LAUNCH_TEST_JARS), "{args}");
        let cp = module_classpath(&root, &model, &root.join("app"), false, false, None, &root.join("cache"), &cancel)
            .unwrap();
        let args = fs::read_to_string(root.join("args.txt")).unwrap();
        assert!(args.lines().any(|a| a == LAUNCH_TEST_JARS), "{args}");
        assert!(args.lines().any(|a| a == "compile"), "{args}");
        assert!(args.lines().any(|a| a == "-DincludeScope=runtime"), "{args}");
        assert!(!cp.contains("shared/target"));
    }

    #[cfg(unix)]
    #[test]
    fn no_build_keeps_the_last_launch_classpath_after_a_pom_change() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        fixture(&root);
        let pom = fs::read_to_string(root.join("app/pom.xml")).unwrap();
        write(
            &root,
            "app/pom.xml",
            &pom.replace("<artifactId>app</artifactId>", "<artifactId>app</artifactId><packaging>pom</packaging>"),
        );
        write(
            &root,
            "mvnw",
            &probe_script(
                "echo called >> calls.txt\nprintf '%s\\n' \"$@\" > args.txt\nmkdir -p app/target repo\ntouch repo/runtime.jar repo/runtime-v2.jar\nif grep -q changed app/pom.xml; then printf \"$PWD/repo/runtime-v2.jar\" > \"app/$probe\"; else printf \"$PWD/repo/runtime.jar\" > \"app/$probe\"; fi\n",
            ),
        );
        fs::set_permissions(root.join("mvnw"), fs::Permissions::from_mode(0o755)).unwrap();
        let model = crate::load(&root, &root.join("cache"), None);
        let cancel = CancellationToken::new();
        let previous =
            module_classpath(&root, &model, &root.join("app"), false, false, None, &root.join("cache"), &cancel)
                .unwrap();
        assert!(previous.contains("repo/runtime.jar"), "{previous}");

        let pom = fs::read_to_string(root.join("app/pom.xml")).unwrap();
        write(&root, "app/pom.xml", &pom.replace("</project>", "<description>changed</description></project>"));
        let launch = module_classpath_without_build(
            &root,
            &model,
            &root.join("app"),
            false,
            false,
            &root.join("cache"),
            &cancel,
        )
        .unwrap();
        assert!(launch.contains("repo/runtime.jar"), "{launch}");
        assert!(!launch.contains("runtime-v2.jar"), "{launch}");
        assert_eq!(fs::read_to_string(root.join("calls.txt")).unwrap().lines().count(), 1);
    }

    #[test]
    fn javac_prefers_the_module_jdk_and_scopes_test_sources() {
        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        let model = fixture(root);
        let file = root.join("app/src/test/java/demo/MainTest.java");
        let target = single_file_target(root, &model, &file).unwrap();
        let jdk = root.join("jdk");
        fs::create_dir_all(jdk.join("bin")).unwrap();
        let exe = if cfg!(windows) { "javac.exe" } else { "javac" };
        fs::write(jdk.join("bin").join(exe), "fake").unwrap();
        let mut target = target;
        target.top.env.insert("JAVA_HOME".into(), jdk.to_string_lossy().into_owned());
        let step = javac_step(&target, &file, "/repo/a.jar", &find_javac(&target.top.env)).unwrap();
        assert!(step.program.ends_with(exe));
        assert!(target.out_dir.is_dir());
        let args = step.args.join(" ");
        assert!(args.contains("-encoding UTF-8"), "{args}");
        assert!(args.contains("-d ") && args.contains("test-classes"), "{args}");
        assert!(args.contains("-cp /repo/a.jar"), "{args}");
        assert!(args.contains("MainTest.java"), "{args}");
        // Test sources resolve their own and the main sources, without writing them.
        let sourcepath = step.args.iter().position(|a| a == "-sourcepath").map(|i| step.args[i + 1].clone());
        let roots = sourcepath.expect("a -sourcepath");
        assert!(roots.contains("src/test/java") && roots.contains("src/main/java"), "{roots}");
        assert!(step.args.iter().any(|a| a == "-implicit:none"), "{args}");
        // No `JAVA_HOME`: plain `javac` from `PATH`.
        assert_eq!(find_javac(&BTreeMap::new()), exe);
    }

    /// The classpath probe runs the project's Maven command with `-pl … -am`
    /// `dependency:build-classpath`; the fake `mvnw` below only records its
    /// arguments and writes a canned classpath file for the `-pl` module.
    #[cfg(unix)]
    #[test]
    fn classpath_probe_writes_one_file_per_module_and_reads_the_compiled_one() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        fixture(root);
        let script = root.join("mvnw");
        fs::write(
            &script,
            probe_script("printf '%s\\n' \"$@\" > args.txt\npl='.'\nwhile [ $# -gt 0 ]; do\nif [ \"$1\" = \"-pl\" ]; then pl=\"$2\"; shift 2; else shift; fi\ndone\nmkdir -p \"$pl/target\"\nprintf '/repo/a.jar:/repo/b.jar' > \"$pl/$probe\"\n"),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let model = crate::load(root, &root.join("cache"), None);
        let file = root.join("app/src/main/java/demo/Main.java");
        let target = single_file_target(root, &model, &file).unwrap();
        assert!(target.top.command.ends_with("mvnw"));
        assert_eq!(target.pl, "app");
        fs::create_dir_all(root.join("lib/target/test-classes")).unwrap();
        let cp = single_file_classpath(root, &model, &target).unwrap();
        assert!(!std::env::split_paths(&cp).any(|p| p == root.join("lib/target/test-classes")), "{cp}");
        let separator = ':';
        // Reactor class directories first, so fresh outputs shadow installed snapshots.
        let lib = root.join("lib/target/classes").to_string_lossy().into_owned();
        assert!(cp.starts_with(&lib), "{cp}");
        // The module's own classes come first once they exist.
        fs::create_dir_all(root.join("app/target/classes")).unwrap();
        let cp = single_file_classpath(root, &model, &target).unwrap();
        let own = root.join("app/target/classes").to_string_lossy().into_owned();
        assert!(cp.starts_with(&format!("{own}:{lib}")), "{cp}");
        assert!(cp.contains("/repo/a.jar"), "{cp}");
        assert!(cp.contains("/repo/b.jar"), "{cp}");
        assert!(cp.split(separator).count() >= 3, "{cp}");
        let args = fs::read_to_string(root.join("args.txt")).unwrap();
        assert!(!args.lines().any(|a| a == "compile" || a == "package"), "{args}");
        assert!(args.lines().any(|a| a == "-DincludeScope=compile"), "{args}");
        fs::create_dir_all(root.join("app/target/test-classes")).unwrap();
        let target = single_file_target(root, &model, &root.join("app/src/test/java/demo/MainTest.java")).unwrap();
        let cp = single_file_classpath(root, &model, &target).unwrap();
        let paths: Vec<_> = std::env::split_paths(&cp).collect();
        assert_eq!(paths[0], root.join("app/target/test-classes"));
        assert!(paths.contains(&root.join("app/target/classes")), "{cp}");
        assert!(!paths.contains(&root.join("lib/target/test-classes")), "{cp}");
        let args = fs::read_to_string(root.join("args.txt")).unwrap();
        assert!(args.lines().any(|a| a == "-DincludeScope=test"), "{args}");
    }

    /// A dependency declared with a classifier selects that classified artifact, not the
    /// module's whole `target/classes`. Reactor class directories may only shadow the
    /// plain (`jar`, no classifier) artifact of an upstream module (#12209).
    #[cfg(unix)]
    #[test]
    fn classifier_dependencies_do_not_pull_reactor_class_directories() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        fixture(root);
        // `app` consumes `lib` only through a `persistence` classified artifact, as a
        // `maven-jar-plugin` `<includes>` filter would produce it.
        let pom = fs::read_to_string(root.join("app/pom.xml")).unwrap();
        write(
            root,
            "app/pom.xml",
            &pom.replace(
                "<artifactId>lib</artifactId><version>1</version>",
                "<artifactId>lib</artifactId><version>1</version><classifier>persistence</classifier>",
            ),
        );
        let script = root.join("mvnw");
        fs::write(
            &script,
            probe_script("printf '%s\\\\n' \"$@\" > args.txt\npl='.'\nwhile [ $# -gt 0 ]; do\nif [ \"$1\" = \"-pl\" ]; then pl=\"$2\"; shift 2; else shift; fi\ndone\nmkdir -p \"$pl/target\"\nprintf '/repo/order-persistence.jar' > \"$pl/$probe\"\n"),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir_all(root.join("lib/target/classes")).unwrap();
        let model = crate::load(root, &root.join("cache"), None);
        let target = single_file_target(root, &model, &root.join("app/src/main/java/demo/Main.java")).unwrap();
        let cp = single_file_classpath(root, &model, &target).unwrap();
        let paths: Vec<_> = std::env::split_paths(&cp).collect();
        assert!(
            !paths.contains(&root.join("lib/target/classes")),
            "classified dependency must not carry the module's target/classes: {cp}"
        );
        assert!(paths.contains(&PathBuf::from("/repo/order-persistence.jar")), "{cp}");
    }

    /// Launches request Maven's matching scope without adding reactor test outputs.
    #[cfg(unix)]
    #[test]
    fn launch_module_classpath_uses_the_matching_dependency_scope() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        fixture(root);
        let script = root.join("mvnw");
        fs::write(
            &script,
            probe_script("printf '%s\\n' \"$@\" > args.txt\npl='.'\nwhile [ $# -gt 0 ]; do\nif [ \"$1\" = \"-pl\" ]; then pl=\"$2\"; shift 2; else shift; fi\ndone\nmkdir -p \"$pl/target\"\nprintf '/repo/runtime.jar:/repo/fixture-tests.jar:/repo/fixture/target/test-classes' > \"$pl/$probe\"\n"),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let model = crate::load(root, &root.join("cache"), None);

        for dir in
            ["app/target/classes", "app/target/test-classes", "lib/target/test-classes", "shared/target/test-classes"]
        {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        let cache = root.join("cache");
        let runtime =
            module_classpath(root, &model, &root.join("app"), false, false, None, &cache, &CancellationToken::new())
                .unwrap();
        let paths: Vec<_> = std::env::split_paths(&runtime).collect();
        assert!(paths.contains(&root.join("app/target/classes")), "{runtime}");
        assert!(paths.contains(&root.join("lib/target/classes")), "{runtime}");
        assert!(!paths.contains(&root.join("app/target/test-classes")), "{runtime}");
        assert!(!paths.contains(&root.join("lib/target/test-classes")), "{runtime}");
        assert!(paths.contains(&root.join("shared/target/classes")), "{runtime}");
        assert!(!paths.contains(&root.join("shared/target/test-classes")), "{runtime}");
        assert!(paths.contains(&PathBuf::from("/repo/fixture-tests.jar")), "{runtime}");
        assert!(paths.contains(&PathBuf::from("/repo/fixture/target/test-classes")), "{runtime}");
        assert!(runtime.contains("/repo/runtime.jar"), "{runtime}");
        let args = fs::read_to_string(root.join("args.txt")).unwrap();
        assert!(args.lines().any(|a| a == "compile"), "{args}");
        assert!(!args.lines().any(|a| a == "package"), "{args}");
        assert!(args.lines().any(|a| a == "-DincludeScope=runtime"), "{args}");
        let runtime_probe = args.lines().find_map(|a| a.strip_prefix("-Dmdep.outputFile=")).unwrap();

        let test =
            module_classpath(root, &model, &root.join("app"), true, false, None, &cache, &CancellationToken::new())
                .unwrap();
        assert!(test.contains("/repo/fixture-tests.jar"), "{test}");
        let paths: Vec<_> = std::env::split_paths(&test).collect();
        assert!(paths.contains(&root.join("app/target/test-classes")), "{test}");
        assert!(paths.contains(&root.join("app/target/classes")), "{test}");
        assert!(paths.contains(&root.join("lib/target/classes")), "{test}");
        assert!(!paths.contains(&root.join("lib/target/test-classes")), "{test}");
        assert!(paths.contains(&root.join("shared/target/classes")), "{test}");
        assert!(!paths.contains(&root.join("shared/target/test-classes")), "{test}");
        assert!(paths.contains(&PathBuf::from("/repo/fixture/target/test-classes")), "{test}");
        let test_args = fs::read_to_string(root.join("args.txt")).unwrap();
        assert!(test_args.lines().any(|a| a == "-DincludeScope=test"), "{test_args}");
        let test_probe = test_args.lines().find_map(|a| a.strip_prefix("-Dmdep.outputFile=")).unwrap();
        assert_ne!(runtime_probe, test_probe);
    }

    /// A provided (compile) probe failure keeps the runtime classpath the runtime probe
    /// resolved (#11244): a Spring Boot launch still runs on the dependencies the first
    /// probe wrote, without the `provided` additions of the second one.
    #[cfg(unix)]
    #[test]
    fn a_failed_provided_probe_keeps_the_resolved_runtime_classpath() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        fixture(root);
        let script = root.join("mvnw");
        fs::write(
            &script,
            probe_script(
                "printf '%s\\n' \"$@\" >> args.txt\nif printf '%s\\n' \"$@\" | grep -q 'includeScope=compile'; then exit 1; fi\nmkdir -p app/target\nprintf '/repo/runtime.jar' > \"app/$probe\"\n",
            ),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let model = crate::load(root, &root.join("cache"), None);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();

        let classpath = module_classpath(root, &model, &root.join("app"), false, true, None, &cache, &cancel).unwrap();
        let paths: Vec<_> = std::env::split_paths(&classpath).collect();
        assert!(paths.contains(&PathBuf::from("/repo/runtime.jar")), "{classpath}");
        assert!(paths.contains(&root.join("lib/target/classes")), "{classpath}");
        let args = fs::read_to_string(root.join("args.txt")).unwrap();
        assert!(args.lines().any(|a| a == "-DincludeScope=runtime"), "{args}");
        // Both probes ran; only the compile one failed.
        assert_eq!(args.lines().filter(|a| a.ends_with(":build-classpath")).count(), 2, "{args}");
    }

    /// A Spring Boot launch keeps `provided` dependencies such as the embedded servlet container of a
    /// war project; Maven's runtime scope leaves them out, its compile scope has them.
    #[cfg(unix)]
    #[test]
    fn launch_module_classpath_adds_provided_dependencies_when_asked() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        fixture(root);
        let script = root.join("mvnw");
        fs::write(
            &script,
            probe_script(
                "printf '%s\\n' \"$@\" >> args.txt\npl='.'\nwhile [ $# -gt 0 ]; do\nif [ \"$1\" = \"-pl\" ]; then pl=\"$2\"; shift 2; else shift; fi\ndone\nmkdir -p \"$pl/target\"\ncase \"$probe\" in\n*ide-compile-cp.txt) printf '/repo/web.jar:/repo/tomcat-embed-core.jar:/repo/jdbc.jar' > \"$pl/$probe\";;\n*) printf '/repo/web.jar:/repo/jdbc.jar' > \"$pl/$probe\";;\nesac\n",
            ),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let model = crate::load(root, &root.join("cache"), None);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();

        let plain = module_classpath(root, &model, &root.join("app"), false, false, None, &cache, &cancel).unwrap();
        assert!(!plain.contains("tomcat-embed-core.jar"), "{plain}");

        let provided = module_classpath(root, &model, &root.join("app"), false, true, None, &cache, &cancel).unwrap();
        let paths: Vec<_> = std::env::split_paths(&provided).collect();
        assert!(paths.contains(&PathBuf::from("/repo/tomcat-embed-core.jar")), "{provided}");
        assert_eq!(paths.iter().filter(|p| p.as_path() == Path::new("/repo/web.jar")).count(), 1, "{provided}");
        let args = fs::read_to_string(root.join("args.txt")).unwrap();
        assert!(args.lines().any(|a| a == "-DincludeScope=compile"), "{args}");

        let cached = module_classpath(root, &model, &root.join("app"), false, true, None, &cache, &cancel).unwrap();
        assert_eq!(cached, provided);
        let test = module_classpath(root, &model, &root.join("app"), true, true, None, &cache, &cancel).unwrap();
        assert!(!test.contains("tomcat-embed-core.jar"), "{test}");
    }

    #[cfg(unix)]
    #[test]
    fn system_jars_augment_maven_javac_and_launch_classpaths() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        write(
            &root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version>
            <packaging>pom</packaging><modules><module>app</module></modules>
            <properties><lib.dir>src/main/resources/lib</lib.dir></properties></project>"#,
        );
        write(
            &root,
            "app/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>app</artifactId>
            <properties><lib.file>${lib.dir}/offline.jar</lib.file></properties>
            <dependencies>
                <dependency><groupId>local</groupId><artifactId>offline</artifactId><version>1</version>
                    <scope>system</scope><systemPath>${pom.basedir}/${lib.file}</systemPath></dependency>
                <dependency><groupId>local</groupId><artifactId>late</artifactId><version>1</version>
                    <scope>system</scope><systemPath>${project.basedir}/${lib.dir}/late.jar</systemPath></dependency>
                <dependency><groupId>local</groupId><artifactId>directory</artifactId><version>1</version>
                    <scope>system</scope><systemPath>${project.basedir}/${lib.dir}</systemPath></dependency>
            </dependencies></project>"#,
        );
        let jars = "app/src/main/resources/lib";
        write(&root, &format!("{jars}/offline.jar"), "");
        write(&root, "app/src/main/java/demo/Main.java", "class Main {}");
        // The scope-filtered Maven classpath can contain no dependencies.
        write(&root, "mvnw", &probe_script("mkdir -p app/target\n: > \"app/$probe\"\n"));
        fs::set_permissions(root.join("mvnw"), fs::Permissions::from_mode(0o755)).unwrap();

        let cache = root.join("cache");
        let model = crate::load(&root, &cache, None);
        let module = root.join("app");
        let file = module.join("src/main/java/demo/Main.java");
        let jar = root.join(jars).join("offline.jar");
        let plan = compile_file_plan(&root, &model, &file).unwrap();
        assert!(plan.steps[0].args.windows(2).any(|arg| arg[0] == "-cp" && Path::new(&arg[1]) == jar));
        let cancel = CancellationToken::new();
        let cp = module_classpath(&root, &model, &module, false, false, None, &cache, &cancel).unwrap();
        let paths: Vec<_> = std::env::split_paths(&cp).collect();
        assert_eq!(paths, [module.join("target/classes"), jar.clone()]);
        assert!(maven_system_classpath(&root, &model, &root).is_empty());

        // Adding a previously absent jar or deleting an old one updates a no-build launch.
        fs::remove_file(jar).unwrap();
        write(&root, &format!("{jars}/late.jar"), "");
        fs::remove_file(root.join("mvnw")).unwrap();
        let cp = module_classpath_without_build(&root, &model, &module, false, false, &cache, &cancel).unwrap();
        let paths: Vec<_> = std::env::split_paths(&cp).collect();
        assert_eq!(paths, [module.join("target/classes"), root.join(jars).join("late.jar")]);
    }

    /// Modules launched together resolve their classpaths in one Maven probe and leave
    /// the others' cached; a probe another module breaks still resolves the first one.
    #[cfg(unix)]
    #[test]
    fn launch_modules_share_one_classpath_probe() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        fixture(root);
        write(root, "lib/src/main/java/demo/Lib.java", "class Lib {}");
        let script = root.join("mvnw");
        fs::write(
            &script,
            probe_script("echo \"$@\" >> calls.txt\npl='.'\nwhile [ $# -gt 0 ]; do\nif [ \"$1\" = \"-pl\" ]; then pl=\"$2\"; shift 2; else shift; fi\ndone\ncase \"$pl\" in *lib*) [ -f lib/broken ] && exit 1;; esac\nfor m in $(echo \"$pl\" | tr ',' ' '); do mkdir -p \"$m/target\" repo; touch \"repo/$m.jar\"; printf \"$PWD/repo/$m.jar\" > \"$m/$probe\"; done\n"),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let model = crate::load(root, &root.join("cache"), None);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let calls = || fs::read_to_string(root.join("calls.txt")).unwrap_or_default().lines().count();
        let modules = [root.join("app"), root.join("lib"), root.join("app")];
        let app = module_classpaths(root, &model, &modules, false, false, None, &cache, &cancel).unwrap();
        assert!(app.contains("/repo/app.jar") && !app.contains("repo/lib.jar"), "{app}");
        assert_eq!(calls(), 1);
        assert!(fs::read_to_string(root.join("calls.txt")).unwrap().contains("-pl app,lib -am compile"));
        let lib = module_classpath(root, &model, &root.join("lib"), false, false, None, &cache, &cancel).unwrap();
        assert!(lib.contains("/repo/lib.jar"), "{lib}");
        assert_eq!(calls(), 1, "lib's classpath came from the shared probe");
        // A probe another module breaks is retried for the first module alone.
        write(root, "lib/src/main/java/demo/Lib.java", "class Lib { int changed; }");
        write(root, "lib/broken", "");
        let app =
            module_classpaths(root, &model, &[root.join("app"), root.join("lib")], false, false, None, &cache, &cancel)
                .unwrap();
        assert!(app.contains("/repo/app.jar"), "{app}");
        assert_eq!(calls(), 3, "the shared probe failed, then app was probed alone");
        // The first module's own failure stays its failure.
        assert!(module_classpath(root, &model, &root.join("lib"), false, false, None, &cache, &cancel).is_err());
    }

    /// The launch classpath follows the Maven runner JDK and is reused until that
    /// build input changes; the probe does not run packaging plugins.
    #[cfg(unix)]
    #[test]
    fn launch_classpath_cache_follows_the_runner_jdk_and_format() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        fixture(root);
        let script = root.join("mvnw");
        // `dependency:build-classpath` reports reactor outputs as absolute paths. Keep
        // the fake probe faithful so the cache's existence check sees the output.
        fs::write(
            &script,
            probe_script("printf x >> calls.txt\npl='.'\nwhile [ $# -gt 0 ]; do\nif [ \"$1\" = \"-pl\" ]; then pl=\"$2\"; shift 2; else shift; fi\ndone\nmkdir -p \"$pl/target/classes\" \"$JAVA_HOME/classpath\"\n: > \"$JAVA_HOME/classpath/jdk.jar\"\nprintf '%s/classpath/jdk.jar:%s/%s/target/classes:%s/empty/target/classes' \"$JAVA_HOME\" \"$(pwd)\" \"$pl\" \"$(pwd)\" > \"$pl/$probe\"\n"),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let mut model = crate::load(root, &root.join("cache"), None);
        for (name, version) in [("jdk21", "21"), ("jdk8", "8")] {
            let home = root.join(name);
            fs::create_dir_all(home.join("bin")).unwrap();
            fs::write(home.join("release"), format!("JAVA_VERSION=\"{version}\"\n")).unwrap();
            fs::write(home.join("bin/java"), "").unwrap();
        }
        fs::create_dir_all(root.join("app/target/classes")).unwrap();
        let cache = root.join("classpath-cache");
        let cancel = CancellationToken::new();
        let jdk21 = root.join("jdk21");
        for project in &mut model.maven.as_mut().unwrap().projects {
            project.env.insert("JAVA_HOME".into(), jdk21.to_string_lossy().into_owned());
        }
        let first = module_classpath(root, &model, &root.join("app"), false, false, None, &cache, &cancel).unwrap();
        assert!(first.contains("jdk21/classpath/jdk.jar"), "{first}");
        assert!(!first.contains("jdk8/classpath/jdk.jar"), "{first}");
        let second = module_classpath(root, &model, &root.join("app"), false, false, None, &cache, &cancel).unwrap();
        assert_eq!(second, first);
        assert_eq!(fs::read_to_string(root.join("calls.txt")).unwrap(), "x");

        let record = classpath_cache_path(root, &cache, &root.join("app"), false, false).unwrap();
        let current: serde_json::Value = serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
        let test_output = root.join("lib/target/test-classes");
        fs::create_dir_all(&test_output).unwrap();
        let polluted = std::env::join_paths(std::env::split_paths(&first).chain([test_output])).unwrap();
        let mut calls = "x".to_owned();
        for version in [None, Some(0), Some(4), Some(5), Some(u32::MAX)] {
            let mut stale = current.clone();
            stale["classpath"] = polluted.to_string_lossy().as_ref().into();
            if let Some(version) = version {
                stale["version"] = version.into();
            } else {
                stale.as_object_mut().unwrap().remove("version");
            }
            fs::write(&record, serde_json::to_vec(&stale).unwrap()).unwrap();
            let rebuilt =
                module_classpath(root, &model, &root.join("app"), false, false, None, &cache, &cancel).unwrap();
            assert_eq!(rebuilt, first, "incompatible cache format {version:?} must be rebuilt");
            calls.push('x');
            assert_eq!(fs::read_to_string(root.join("calls.txt")).unwrap(), calls);
            let reused =
                module_classpath(root, &model, &root.join("app"), false, false, None, &cache, &cancel).unwrap();
            assert_eq!(reused, rebuilt);
            assert_eq!(fs::read_to_string(root.join("calls.txt")).unwrap(), calls);
        }

        let jdk8 = root.join("jdk8");
        for project in &mut model.maven.as_mut().unwrap().projects {
            project.env.insert("JAVA_HOME".into(), jdk8.to_string_lossy().into_owned());
        }
        let switched = module_classpath(root, &model, &root.join("app"), false, false, None, &cache, &cancel).unwrap();
        assert!(switched.contains("jdk8/classpath/jdk.jar"), "{switched}");
        assert!(!switched.contains("jdk21/classpath/jdk.jar"), "{switched}");
        calls.push('x');
        assert_eq!(fs::read_to_string(root.join("calls.txt")).unwrap(), calls);
    }

    #[test]
    fn javac_step_omits_empty_classpath_and_uses_source_target_on_jdk_8() {
        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        let mut model = fixture(root);
        let file = root.join("app/src/main/java/demo/Main.java");
        let jdk8 = root.join("jdk8");
        fs::create_dir_all(jdk8.join("bin")).unwrap();
        fs::write(jdk8.join("release"), "JAVA_VERSION=\"1.8.0_372\"\n").unwrap();
        let project = model.maven.as_mut().unwrap().projects.iter_mut().find(|p| p.dir == "app").unwrap();
        project.java_version = Some(8);
        let mut target = single_file_target(root, &model, &file).unwrap();
        target.top.env.insert("JAVA_HOME".into(), jdk8.to_string_lossy().into_owned());
        let step = javac_step(&target, &file, "", "javac").unwrap();
        assert!(!step.args.iter().any(|a| a == "-cp"), "{:?}", step.args);
        assert!(step.args.iter().any(|a| a == "-g"), "{:?}", step.args);
        assert!(step.args.windows(4).any(|w| w == ["-source", "1.8", "-target", "1.8"]), "{:?}", step.args);
        assert!(!step.args.iter().any(|a| a == "--release"), "{:?}", step.args);
    }

    #[cfg(unix)]
    #[test]
    fn gradle_single_file_compiles_with_source_set_classpath_and_siblings() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        write(root, "settings.gradle", "include ':lib', ':app'");
        write(root, "lib/build.gradle", "plugins { id 'java' }");
        write(root, "app/build.gradle", "plugins { id 'java' }");
        write(root, "app/src/main/java/demo/App.java", "package demo; class App {}");
        write(root, "app/src/test/java/demo/AppTest.java", "package demo; class AppTest {}");
        fs::create_dir_all(root.join("lib/build/classes/java/main")).unwrap();
        fs::create_dir_all(root.join("app/build/classes/java/main")).unwrap();
        let wrapper = root.join("gradlew");
        fs::write(
            &wrapper,
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > gradle_args.txt\nscope='main'\nfor a in \"$@\"; do\ncase \"$a\" in -Popenidea.scope=*) scope=\"${a#-Popenidea.scope=}\" ;; esac\ndone\nprintf '@openidea-compile-cp\\t{\"outDir\":\"%s/app/build/classes/java/%s\",\"classpath\":[\"%s/deps/guava.jar\"],\"srcDirs\":[\"%s/app/src/%s/java\"],\"release\":17}\\n' \"$PWD\" \"$scope\" \"$PWD\" \"$PWD\" \"$scope\"\n",
        )
        .unwrap();
        fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755)).unwrap();

        let mut model = crate::load(root, &root.join("cache"), None);
        // A user's ~/.gradle/gradle.properties may enable Isolated Projects.
        model.gradle[0].env.insert("GRADLE_USER_HOME".into(), root.join("gradle-home").to_string_lossy().into_owned());
        let cache = root.join("cache");
        let cancel = CancellationToken::new();

        let main_file = root.join("app/src/main/java/demo/App.java");
        let main_plan = gradle_compile_file_plan(root, &model, &main_file, "GBK", &cache, &cancel).unwrap();
        assert_eq!(main_plan.system, BuildSystem::Gradle);
        assert_eq!(main_plan.title, "Compile App.java");
        let step = &main_plan.steps[0];
        assert!(step.args.windows(2).any(|w| w == ["-encoding", "GBK"]));
        let args = fs::read_to_string(root.join("gradle_args.txt")).unwrap();
        // Without Isolated Projects: the command line and script from before #8261.
        let script = cache.join("gradle-compile-cp.init.gradle").to_string_lossy().into_owned();
        let expected = [
            "--console=plain",
            "-q",
            "-Dorg.gradle.configuration-cache=false",
            "-Dorg.gradle.unsafe.configuration-cache=off",
            "--init-script",
            script.as_str(),
            "-Popenidea.target=:app",
            "-Popenidea.scope=main",
            "help",
        ];
        assert_eq!(args.lines().collect::<Vec<_>>(), expected);
        assert_eq!(fs::read_to_string(&script).unwrap(), GRADLE_COMPILE_CP_INIT_SCRIPT);
        let cp = &step.args[step.args.iter().position(|a| a == "-cp").unwrap() + 1];
        let paths: Vec<_> = std::env::split_paths(cp).collect();
        assert!(paths.contains(&root.join("app/build/classes/java/main")), "{cp}");
        assert!(paths.contains(&root.join("lib/build/classes/java/main")), "{cp}");
        assert!(paths.contains(&root.join("deps/guava.jar")), "{cp}");
        assert!(step.args.windows(2).any(|w| w == ["--release", "17"]), "{:?}", step.args);
        assert!(step.args.iter().any(|a| a == "-implicit:none"), "{:?}", step.args);

        // The dependencies alone, for a tool that adds the module's classes itself.
        let set = gradle_source_set(root, &model, &root.join("app"), false, &cache, &cancel).unwrap();
        assert_eq!(set.classpath, [root.join("deps/guava.jar")]);
        assert_eq!(set.source_roots, [root.join("app/src/main/java")]);

        let test_file = root.join("app/src/test/java/demo/AppTest.java");
        let probe = fs::read_to_string(&wrapper).unwrap();
        fs::write(&wrapper, probe.replace(r#""release":17"#, r#""release":17,"encoding":"ISO-8859-15""#)).unwrap();
        let test_plan = gradle_compile_file_plan(root, &model, &test_file, "GBK", &cache, &cancel).unwrap();
        assert_eq!(test_plan.title, "Compile AppTest.java");
        let test_step = &test_plan.steps[0];
        assert!(test_step.args.windows(2).any(|w| w == ["-encoding", "ISO-8859-15"]));
        let args = fs::read_to_string(root.join("gradle_args.txt")).unwrap();
        assert!(args.lines().any(|a| a == "-Popenidea.scope=test"), "{args}");
        assert!(
            test_step.args.windows(2).any(|w| w == ["-d", &root.join("app/build/classes/java/test").to_string_lossy()])
        );
    }

    /// A build that fails with Isolated Projects kept runs Gradle twice once, then once per sync or
    /// probe until its build files change.
    #[cfg(unix)]
    #[test]
    fn gradle_build_failing_with_isolated_projects_runs_gradle_twice_only_until_its_files_change() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, "settings.gradle", "include ':app'");
        write(root, "gradle.properties", "org.gradle.isolated-projects=true\n");
        write(root, "app/build.gradle", "plugins { id 'java' }");
        write(root, "app/src/main/java/demo/App.java", "package demo; class App {}");
        let wrapper = root.join("gradlew");
        let log = "case \"$*\" in *openidea.isolated*) echo ip >> calls ;; *) echo plain >> calls ;; esac";
        fs::write(&wrapper, format!("#!/bin/sh\n{log}\necho broken >&2\nexit 1\n")).unwrap();
        fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755)).unwrap();
        let cache = root.join("cache");
        let home =
            BTreeMap::from([("GRADLE_USER_HOME".to_owned(), root.join("gradle-home").to_string_lossy().into_owned())]);
        let options = crate::SyncOptions { env: home.clone(), ..Default::default() };
        let load = || {
            let mut model = crate::load(root, &cache, None);
            model.gradle[0].env.extend(home.clone());
            model
        };
        let sync =
            || crate::sync_gradle_model(root, &cache, &load().gradle[0], &options, &CancellationToken::new(), &|_| {});
        let probe = || {
            let file = root.join("app/src/main/java/demo/App.java");
            assert!(
                gradle_compile_file_plan(root, &load(), &file, "UTF-8", &cache, &CancellationToken::new()).is_err()
            );
        };
        let calls = |expected: &str| {
            assert_eq!(
                fs::read_to_string(root.join("calls")).unwrap().split_whitespace().collect::<Vec<_>>().join(" "),
                expected
            );
        };
        sync().unwrap();
        calls("ip plain");
        sync().unwrap();
        probe();
        calls("ip plain plain plain");
        write(root, "app/build.gradle", "plugins { id 'java' }\nversion = '2'");
        probe();
        sync().unwrap();
        calls("ip plain plain plain ip plain ip plain");
    }

    /// The failure is remembered for the projects the sync reported, not those it started from: a
    /// project the settings compute is not read again with Isolated Projects by the next probe or sync.
    #[cfg(unix)]
    #[test]
    fn a_remembered_isolated_projects_failure_holds_for_the_projects_the_sync_reported() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        // Gradle reports `:extra`, which a settings script computes and the settings parser can't see.
        write(root, "settings.gradle", "include ':app'");
        write(root, "gradle.properties", "org.gradle.isolated-projects=true\n");
        write(root, "app/build.gradle", "plugins { id 'java' }");
        write(root, "extra/build.gradle", "plugins { id 'java' }");
        write(root, "app/src/main/java/demo/App.java", "package demo; class App {}");
        let report: String = [(":", ""), (":app", "/app"), (":extra", "/extra")]
            .iter()
            .map(|(path, sub)| {
                format!("echo '@openidea-model\t{{\"path\":\"{path}\",\"dir\":\"{}{sub}\"}}'\n", root.display())
            })
            .collect();
        let wrapper = root.join("gradlew");
        fs::write(
            &wrapper,
            format!(
                "#!/bin/sh\ncase \"$*\" in *openidea.isolated*) echo ip >> calls; exit 1 ;; esac\necho plain >> calls\ncase \"$*\" in *tasks*) ;; *) exit 1 ;; esac\n{report}"
            ),
        )
        .unwrap();
        fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755)).unwrap();
        let cache = root.join("cache");
        let home =
            BTreeMap::from([("GRADLE_USER_HOME".to_owned(), root.join("gradle-home").to_string_lossy().into_owned())]);
        let options = crate::SyncOptions { env: home.clone(), ..Default::default() };
        let load = || {
            let mut model = crate::load(root, &cache, None);
            model.gradle[0].env.extend(home.clone());
            model
        };
        let sync =
            || crate::sync_gradle_model(root, &cache, &load().gradle[0], &options, &CancellationToken::new(), &|_| {});
        sync().unwrap();
        assert!(load().gradle[0].projects.iter().any(|p| p.path == ":extra"));
        let file = root.join("app/src/main/java/demo/App.java");
        assert!(gradle_compile_file_plan(root, &load(), &file, "UTF-8", &cache, &CancellationToken::new()).is_err());
        sync().unwrap();
        let calls = fs::read_to_string(root.join("calls")).unwrap();
        assert_eq!(calls.split_whitespace().collect::<Vec<_>>().join(" "), "ip plain plain plain");

        // A failed fallback loses the computed project from the latest report. Its build file
        // must not silently drop out of the failure stamp and keep isolated syncs disabled.
        let working = fs::read_to_string(&wrapper).unwrap();
        fs::write(&wrapper, "#!/bin/sh\necho plain >> calls\nexit 1\n").unwrap();
        sync().unwrap();
        fs::write(&wrapper, working).unwrap();
        write(root, "extra/build.gradle", "plugins { id 'java' }\nversion = '2'");
        sync().unwrap();
        let calls = fs::read_to_string(root.join("calls")).unwrap();
        assert_eq!(calls.split_whitespace().collect::<Vec<_>>().join(" "), "ip plain plain plain plain ip plain");
    }

    /// The classpath probe leaves Isolated Projects on (#8261) but configures the build every time, as
    /// before: a reused classpath could miss what a repository didn't serve. Both probes plan the step
    /// the build plans without Isolated Projects. Needs `JAVA_HOME` and Gradle
    /// (`OPENIDEA_TEST_GRADLE`, else `gradle` on the search path).
    #[test]
    fn gradle_single_file_classpath_keeps_isolated_projects() {
        let Some((gradle, _)) = crate::gradle::test_gradle() else {
            eprintln!("skipped: needs JAVA_HOME and gradle (OPENIDEA_TEST_GRADLE)");
            return;
        };
        const ISOLATED: &str = "org.gradle.daemon=false\norg.gradle.configuration-cache=true\norg.gradle.isolated-projects=true\norg.gradle.unsafe.isolated-projects=true\n";
        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        write(root, "gradle.properties", ISOLATED);
        // A reused configuration cache skips the settings script: it counts the configurations.
        write(
            root,
            "settings.gradle",
            "rootProject.name = 'root'\ninclude 'lib', 'app'\nnew File(settingsDir, 'configured.txt') << 'x'\n",
        );
        write(root, "lib/build.gradle", "plugins { id 'java' }\n");
        write(
            root,
            "app/build.gradle",
            "plugins { id 'java' }\ndependencies { implementation project(':lib'); implementation files('libs/dep.jar') }\n",
        );
        write(root, "app/libs/dep.jar", "");
        write(root, "app/src/main/java/demo/App.java", "package demo; class App {}");
        fs::create_dir_all(root.join("app/build/classes/java/main")).unwrap();
        let cache = root.join("cache");
        let mut model = crate::load(root, &cache, None);
        model.gradle[0].command = gradle.to_string_lossy().into_owned();
        let file = root.join("app/src/main/java/demo/App.java");
        let classpath = || {
            let plan =
                gradle_compile_file_plan(root, &model, &file, "UTF-8", &cache, &CancellationToken::new()).unwrap();
            let args = &plan.steps[0].args;
            args[args.iter().position(|a| a == "-cp").unwrap() + 1].clone()
        };
        let stored = classpath();
        assert_eq!(classpath(), stored);
        assert_eq!(fs::read_to_string(root.join("configured.txt")).unwrap(), "xx", "a probe reused the cache");
        write(root, "gradle.properties", "org.gradle.daemon=false\n");
        assert_eq!(classpath(), stored);
        write(root, "gradle.properties", ISOLATED);
        // A name collision must never run a user task, even in a subproject.
        write(
            root,
            "lib/build.gradle",
            "plugins { id 'java' }\ndef marker = file('ran')\ntasks.register('openideaCompileCp') { doLast { marker.text = 'yes' } }\n",
        );
        assert_eq!(classpath(), stored);
        assert!(!root.join("lib/ran").exists());
        // A late registration can follow the init script's afterProject callback.
        write(
            root,
            "lib/build.gradle",
            r#"plugins { id 'java' }
def marker = file('ran')
tasks.register('sideEffect') { doLast { marker.text = 'yes' } }
afterEvaluate { tasks.register('openideaCompileCp') { dependsOn 'sideEffect' } }
"#,
        );
        assert_eq!(classpath(), stored);
        assert!(!root.join("lib/ran").exists(), "ran a dependency of a late user task");
        write(root, "lib/build.gradle", "plugins { id 'java' }\n");
        // A root project with a task of the probe's name: probed as before.
        write(root, "build.gradle", "tasks.register('openideaCompileCp')\n");
        assert_eq!(classpath(), stored);
    }

    /// A Maven repository on 127.0.0.1 serving `dir`, answering 503 while `down` is set.
    fn flaky_repository(dir: std::path::PathBuf, down: std::sync::Arc<std::sync::atomic::AtomicBool>) -> u16 {
        use std::io::{BufRead, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut reader = std::io::BufReader::new(stream.try_clone().unwrap());
                let mut request = String::new();
                let _ = reader.read_line(&mut request);
                let mut header = String::new();
                while reader.read_line(&mut header).is_ok_and(|n| n > 2) {
                    header.clear();
                }
                let mut words = request.split_whitespace();
                let (method, path) = (words.next().unwrap_or(""), words.next().unwrap_or("/"));
                let unavailable = down.load(std::sync::atomic::Ordering::SeqCst);
                let relative = Path::new(path.trim_start_matches('/'));
                let body = (!unavailable
                    && relative.components().all(|c| matches!(c, std::path::Component::Normal(_))))
                .then(|| fs::read(dir.join(relative)).ok())
                .flatten();
                let status = match (&body, unavailable) {
                    (_, true) => "503 Service Unavailable",
                    (Some(_), _) => "200 OK",
                    (None, _) => "404 Not Found",
                };
                let body = body.unwrap_or_default();
                let _ =
                    write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                if method != "HEAD" {
                    let _ = stream.write_all(&body);
                }
            }
        });
        port
    }

    /// With Isolated Projects, a classpath probed while the repository was down must not be reused once
    /// it is back: `main` resolves it again on every probe. Needs `JAVA_HOME` and Gradle.
    fn probe_after_a_repository_outage(lenient: bool) {
        let Some((gradle, _)) = crate::gradle::test_gradle() else {
            eprintln!("skipped: needs JAVA_HOME and gradle (OPENIDEA_TEST_GRADLE)");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        let down = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        let port = flaky_repository(root.join("repo"), down.clone());
        // Gradle's dependency cache outlives the test: a version of its own.
        let version = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let pom = format!(
            "<project><modelVersion>4.0.0</modelVersion><groupId>demo</groupId><artifactId>late</artifactId><version>{version}</version></project>"
        );
        write(root, &format!("repo/demo/late/{version}/late-{version}.pom"), &pom);
        write(root, &format!("repo/demo/late/{version}/late-{version}.jar"), "");
        write(
            root,
            "gradle.properties",
            "org.gradle.daemon=false\norg.gradle.configuration-cache=true\norg.gradle.isolated-projects=true\norg.gradle.unsafe.isolated-projects=true\n",
        );
        write(root, "settings.gradle", "rootProject.name = 'root'\ninclude 'app'\n");
        let lenient = if lenient {
            "sourceSets.main.compileClasspath = configurations.compileClasspath.incoming.artifactView { lenient = true }.files + files('libs/stable.jar')\n"
        } else {
            ""
        };
        write(
            root,
            "app/build.gradle",
            &format!(
                "plugins {{ id 'java' }}\nrepositories {{ maven {{ url = uri('http://127.0.0.1:{port}/'); allowInsecureProtocol = true }} }}\ndependencies {{ implementation 'demo:late:{version}' }}\n{lenient}"
            ),
        );
        write(root, "app/libs/stable.jar", "");
        write(root, "app/src/main/java/demo/App.java", "package demo; class App {}");
        fs::create_dir_all(root.join("app/build/classes/java/main")).unwrap();
        let cache = root.join("cache");
        let mut model = crate::load(root, &cache, None);
        model.gradle[0].command = gradle.to_string_lossy().into_owned();
        let file = root.join("app/src/main/java/demo/App.java");
        let classpath = || {
            let plan =
                gradle_compile_file_plan(root, &model, &file, "UTF-8", &cache, &CancellationToken::new()).unwrap();
            let args = &plan.steps[0].args;
            args[args.iter().position(|a| a == "-cp").unwrap() + 1].clone()
        };
        classpath();
        down.store(false, std::sync::atomic::Ordering::SeqCst);
        let isolated = classpath();
        // Gradle may remove a downloaded jar from its cache: the next probe downloads it again.
        let late = std::env::split_paths(&isolated).find(|p| p.to_string_lossy().contains("late-"));
        if let Some(late) = late {
            fs::remove_file(&late).unwrap();
            assert_eq!(classpath(), isolated);
            assert!(late.exists(), "a reused probe kept {} after Gradle lost it", late.display());
        }
        write(root, "gradle.properties", "org.gradle.daemon=false\n");
        assert_eq!(isolated, classpath(), "the classpath probed while the repository was down was reused");
    }

    #[test]
    fn gradle_single_file_classpath_is_probed_again_after_a_repository_outage() {
        probe_after_a_repository_outage(false);
    }

    #[test]
    fn gradle_single_file_lenient_classpath_is_probed_again_after_a_repository_outage() {
        probe_after_a_repository_outage(true);
    }

    /// Maven's runtime scope leaves system-scope jars out. The POM reader adds those it can
    /// resolve; Maven is asked for the others, and only then.
    #[cfg(unix)]
    #[test]
    fn launch_runtime_classpath_asks_maven_for_system_jars_the_model_cannot_resolve() {
        use std::os::unix::fs::PermissionsExt;

        let system = |path: &str| {
            format!(
                "<dependencies><dependency><groupId>local</groupId><artifactId>tools</artifactId><version>1</version>\
                <scope>system</scope><systemPath>{path}</systemPath></dependency></dependencies>"
            )
        };
        let profile = format!(
            "<profiles><profile><id>jdk</id><activation><jdk>[9,)</jdk></activation>{}</profile></profiles>",
            system("${project.basedir}/tools.jar")
        );
        for (body, probes) in [
            (system("${java.home}/../lib/tools.jar"), "runtime system"),
            (profile, "runtime system"),
            (system("${project.basedir}/local.jar"), "runtime"),
            (String::new(), "runtime"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let root = ide_core::canonicalize(dir.path()).unwrap();
            write(
                &root,
                "pom.xml",
                &format!(
                    "<project><groupId>demo</groupId><artifactId>app</artifactId><version>1</version>{body}</project>"
                ),
            );
            write(&root, "src/main/java/demo/Main.java", "class Main {}");
            write(&root, "tools.jar", "");
            write(
                &root,
                "mvnw",
                &probe_script(
                    r#"mkdir -p target/classes
case "$*" in
    *-DincludeScope=system*) echo system >> scopes.txt; printf "$PWD/tools.jar" > "$probe";;
    *-DincludeScope=runtime*) echo runtime >> scopes.txt; : > "$probe";;
esac
"#,
                ),
            );
            fs::set_permissions(root.join("mvnw"), fs::Permissions::from_mode(0o755)).unwrap();
            let cache = root.join("cache");
            let model = crate::load(&root, &cache, None);
            let cancel = CancellationToken::new();
            let launch = || module_classpath(&root, &model, &root, false, false, None, &cache, &cancel).unwrap();
            let cp = launch();
            let scopes = || {
                fs::read_to_string(root.join("scopes.txt")).unwrap().split_whitespace().collect::<Vec<_>>().join(" ")
            };
            assert_eq!(scopes(), probes, "{body}");
            assert_eq!(
                std::env::split_paths(&cp).any(|p| p == root.join("tools.jar")),
                probes.ends_with("system"),
                "{cp}"
            );
            // The cached classpath has the jar too.
            assert_eq!(launch(), cp);
            assert_eq!(scopes(), probes, "{body}");
        }
    }

    /// Maven resolves a reactor module's `system`-scope dependency into the runtime classpath
    /// of the modules that depend on it. The launch probe must ask Maven for system jars when
    /// any module of the target's dependency graph declares one, not only the module itself.
    #[cfg(unix)]
    #[test]
    fn launch_runtime_classpath_asks_maven_for_system_jars_of_upstream_modules() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        write(
            &root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version>
            <packaging>pom</packaging><modules><module>lib</module><module>app</module></modules></project>"#,
        );
        write(
            &root,
            "lib/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>lib</artifactId><dependencies><dependency><groupId>com.sun</groupId><artifactId>tools</artifactId>
            <version>1.8.0</version><scope>system</scope><systemPath>${java.home}/../lib/tools.jar</systemPath>
            </dependency></dependencies></project>"#,
        );
        write(
            &root,
            "app/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>app</artifactId><dependencies><dependency><groupId>demo</groupId><artifactId>lib</artifactId>
            <version>1</version></dependency></dependencies></project>"#,
        );
        write(&root, "app/src/main/java/demo/Main.java", "class Main {}");
        write(&root, "tools.jar", "");
        write(
            &root,
            "mvnw",
            &probe_script(
                r#"all="$*"
pl='.'
while [ $# -gt 0 ]; do
    if [ "$1" = "-pl" ]; then pl="$2"; shift 2; else shift; fi
done
mkdir -p "$pl/target"
case "$all" in
    *-DincludeScope=system*) echo system >> scopes.txt; printf "$PWD/tools.jar" > "$pl/$probe";;
    *-DincludeScope=runtime*) echo runtime >> scopes.txt; : > "$pl/$probe";;
esac
"#,
            ),
        );
        write(&root, "lib/target/keep", "");
        fs::set_permissions(root.join("mvnw"), fs::Permissions::from_mode(0o755)).unwrap();
        let cache = root.join("cache");
        let model = crate::load(&root, &cache, None);
        let cancel = CancellationToken::new();
        let launch =
            || module_classpath(&root, &model, &root.join("app"), false, false, None, &cache, &cancel).unwrap();
        let cp = launch();
        let scopes =
            || fs::read_to_string(root.join("scopes.txt")).unwrap().split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(scopes(), "runtime system");
        assert!(std::env::split_paths(&cp).any(|p| p == root.join("tools.jar")), "{cp}");
    }

    /// The POM reader resolves the system-scope jars it can for every module of a launch's
    /// dependency graph; those of an upstream reactor module reach the launch classpath too.
    #[test]
    fn maven_system_classpath_finds_static_jars_of_upstream_modules() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        write(
            &root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version>
            <packaging>pom</packaging><modules><module>lib</module><module>app</module></modules></project>"#,
        );
        write(
            &root,
            "lib/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>lib</artifactId><dependencies><dependency><groupId>com.sun</groupId><artifactId>tools</artifactId>
            <version>1.8.0</version><scope>system</scope>
            <systemPath>${project.basedir}/libs/tools.jar</systemPath></dependency></dependencies></project>"#,
        );
        write(
            &root,
            "app/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>app</artifactId><dependencies><dependency><groupId>demo</groupId><artifactId>lib</artifactId>
            <version>1</version></dependency></dependencies></project>"#,
        );
        write(&root, "lib/libs/tools.jar", "");
        let model = crate::load(&root, &root.join("cache"), None);
        let expected = root.join("lib/libs/tools.jar");
        assert_eq!(maven_system_classpath(&root, &model, &root.join("app")), [expected]);
    }

    /// A launch runs Maven's runtime classpath, which leaves `provided` out: the container
    /// supplies those. `-am` still builds a `provided` reactor module so the app compiles
    /// against it, and the modules of the reactor it built must not reach the launch (#9537).
    #[cfg(unix)]
    #[test]
    fn launch_classpath_takes_a_classifier_jar_from_maven_instead_of_the_whole_module() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        let module = |name: &str, dependencies: &str| {
            let pom = format!(
                "<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>\
                 <artifactId>{name}</artifactId><dependencies>{dependencies}</dependencies></project>"
            );
            write(root, &format!("{name}/pom.xml"), &pom);
        };
        let dependency = |name: &str, extra: &str| {
            format!(
                "<dependency><groupId>demo</groupId><artifactId>{name}</artifactId><version>1</version>{extra}</dependency>"
            )
        };
        write(
            root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging>
            <modules><module>base</module><module>order</module><module>shared</module><module>admin</module></modules></project>"#,
        );
        module("base", "");
        module("order", &dependency("base", ""));
        module("shared", &dependency("order", "<classifier>persistence</classifier>"));
        module("admin", &dependency("shared", ""));
        write(root, "order/src/main/java/demo/Order.java", "class Order {}");
        let script = root.join("mvnw");
        let jar = root.join("order/target/order-1-persistence.jar");
        let probe = format!(
            "pl='.'\nwhile [ $# -gt 0 ]; do\nif [ \"$1\" = \"-pl\" ]; then pl=\"$2\"; shift 2; else shift; fi\ndone\nmkdir -p \"$pl/target\"\nprintf '%s' '{}' > \"$pl/$probe\"\n",
            jar.display()
        );
        fs::write(&script, probe_script(&probe)).unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let cache = root.join("cache");
        let model = crate::load(root, &cache, None);
        for name in ["base", "order", "shared", "admin"] {
            fs::create_dir_all(root.join(name).join("target/classes")).unwrap();
        }
        let cancel = CancellationToken::new();
        let admin = root.join("admin");
        let order = root.join("order/target/classes");
        for (test, provided) in [(false, false), (false, true), (true, false)] {
            let cp = module_classpath(root, &model, &admin, test, provided, None, &cache, &cancel).unwrap();
            let cp: Vec<PathBuf> = std::env::split_paths(&cp).collect();
            assert!(!cp.contains(&order), "{cp:?}");
            assert!(cp.contains(&jar), "{cp:?}");
            // The jar's POM brings the module's own dependencies along.
            for name in ["base", "shared", "admin"] {
                assert!(cp.contains(&root.join(name).join("target/classes")), "{name}: {cp:?}");
            }
        }
        let maven = model.maven.as_ref().unwrap();
        assert!(!maven_classpath_output_dirs(root, maven, &admin, false).contains(&order));
        assert!(!launch_required_class_dirs(root, &model, &admin, false).contains(&order));
        // Maven still builds the module, which packs the jar.
        assert!(maven_launch_output_dirs(root, maven, &admin, false).contains(&order));
        // So a change of its sources is a change of the launch.
        let prints = || launch_fingerprint(root, &model, &admin, false, None, &cancel).unwrap().unwrap();
        let before = prints();
        write(root, "order/src/main/java/demo/Order.java", "class Order { int id; }");
        assert!(prints() != before);

        // A dependency on the module itself, from anywhere, brings its classes back.
        module("admin", &(dependency("shared", "") + &dependency("order", "")));
        let model = crate::load(root, &cache, None);
        let cp = module_classpath(root, &model, &admin, false, false, None, &cache, &cancel).unwrap();
        assert!(std::env::split_paths(&cp).any(|p| p == order), "{cp}");
    }

    #[cfg(unix)]
    #[test]
    fn launch_runtime_classpath_leaves_out_provided_and_test_reactor_modules() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let root_buf = ide_core::canonicalize(dir.path()).unwrap();
        let root = root_buf.as_path();
        write(
            root,
            "pom.xml",
            r#"<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version>
            <packaging>pom</packaging><modules><module>lib</module><module>license</module><module>app</module></modules></project>"#,
        );
        write(
            root,
            "lib/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>lib</artifactId><dependencies>
            <dependency><groupId>demo</groupId><artifactId>license</artifactId><version>1</version></dependency>
            </dependencies></project>"#,
        );
        write(
            root,
            "license/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>license</artifactId></project>"#,
        );
        write(
            root,
            "app/pom.xml",
            r#"<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>
            <artifactId>app</artifactId><dependencies>
            <dependency><groupId>demo</groupId><artifactId>lib</artifactId><version>1</version></dependency>
            <dependency><groupId>demo</groupId><artifactId>license</artifactId><version>1</version>
            <scope>provided</scope></dependency></dependencies></project>"#,
        );
        write(root, "app/src/main/java/demo/Main.java", "class Main {}");
        let script = root.join("mvnw");
        fs::write(
            &script,
            probe_script("printf '%s\\n' \"$@\" > args.txt\npl='.'\nwhile [ $# -gt 0 ]; do\nif [ \"$1\" = \"-pl\" ]; then pl=\"$2\"; shift 2; else shift; fi\ndone\nmkdir -p \"$pl/target\"\nprintf '/repo/runtime.jar' > \"$pl/$probe\"\n"),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let model = crate::load(root, &root.join("cache"), None);
        for dir in ["app/target/classes", "lib/target/classes", "license/target/classes"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let app = root.join("app");
        let provided = root.join("license/target/classes");
        let runtime: Vec<PathBuf> =
            std::env::split_paths(&module_classpath(root, &model, &app, false, false, None, &cache, &cancel).unwrap())
                .collect();
        let test: Vec<PathBuf> =
            std::env::split_paths(&module_classpath(root, &model, &app, true, false, None, &cache, &cancel).unwrap())
                .collect();
        let file = root.join("app/src/main/java/demo/Main.java");
        let target = single_file_target(root, &model, &file).unwrap();
        let compile: Vec<PathBuf> =
            std::env::split_paths(&single_file_classpath(root, &model, &target).unwrap()).collect();
        println!(
            "{{\"provided_on_runtime_classpath\":{},\"provided_on_test_classpath\":{},\"provided_on_compile_classpath\":{},\"compile_scope_module_on_runtime_classpath\":{},\"runtime_jar_on_runtime_classpath\":{}}}",
            runtime.contains(&provided),
            test.contains(&provided),
            compile.contains(&provided),
            runtime.contains(&root.join("lib/target/classes")),
            runtime.iter().any(|p| p.ends_with("runtime.jar")),
        );
        assert!(!runtime.contains(&provided), "the launch runs a provided module's classes: {runtime:?}");
        assert!(runtime.iter().any(|p| p.ends_with("runtime.jar")), "{runtime:?}");
        // A compile-scoped reactor module still shadows its installed snapshot.
        assert!(runtime.contains(&root.join("lib/target/classes")), "{runtime:?}");
        // Maven's test classpath and javac's compile classpath do include `provided`.
        assert!(test.contains(&provided), "{test:?}");
        assert!(compile.contains(&provided), "{compile:?}");

        let pom = app.join("pom.xml");
        let text = fs::read_to_string(&pom).unwrap().replace("<scope>provided</scope>", "<scope>test</scope>");
        fs::write(pom, text).unwrap();
        let model = crate::load(root, &cache, None);
        let runtime_cp = module_classpath(root, &model, &app, false, false, None, &cache, &cancel).unwrap();
        assert!(!std::env::split_paths(&runtime_cp).any(|p| p == provided), "{runtime_cp}");
        let test_cp = module_classpath(root, &model, &app, true, false, None, &cache, &cancel).unwrap();
        assert!(std::env::split_paths(&test_cp).any(|p| p == provided), "{test_cp}");
    }
}
