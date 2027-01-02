//! Maven / Gradle tool windows (the build model and its background sync) and
//! Build › Build Project (compiling with the project's build system).
mod container;
#[cfg(test)]
mod member_pom_tests;
#[cfg(test)]
mod sibling_parent_tests;
mod source_encoding;
mod starters;
pub use starters::SpringStarters;
pub(crate) use starters::StarterSession;
pub(crate) mod workspace;
pub(super) mod workspace_links;
mod workspace_maven;

use super::dependencies::{
    GoogleMavenArtifacts, GoogleMavenGroups, MavenCentralArtifacts, MavenCentralArtifactsByName, MavenCentralGroups,
    MavenCentralVersions, gradle_project_files, is_declared_gradle_catalog,
};
use super::{blocking, blocking_value};
use crate::ops::Channel;
use crate::{Host, Project};
use ide_command::command;

use crate::sync_output::SyncOutput;
use ide_build::compile::{self, BuildEvent, BuildKind, BuildResult};
use ide_build::jbuild::{self, Target};
use ide_build::maven::completion::{
    PomCompletion, PomCompletionKind, PomCompletionOption, PomCompletionTarget, completion_target,
    completion_target_with_properties, local_options, managed_options,
};
use ide_build::maven::sources;
use ide_build::maven::{
    PomDuplicateDependency, PomGoto, PomManagedDeclaration, PomNavigationOptions, default_local_repo,
    local_repository_of, user_settings_file,
};
use ide_build::pom_edit::{ArtifactKey, Exclusion};
use ide_build::{BuildModel, BuildTool, SyncOptions, SyncProgress};
use ide_core::settings::Settings;
use ide_core::{
    CancellationToken, DocId, FileEdit, IdeError, IdeEvent, IdeResult, Location, Pos, Range, RequestId, WorkspaceEdit,
};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// POM gutters in several editors refresh together. A very short cache lets those
/// requests share one reactor scan without serving a stale module list after edits settle.
const MAVEN_MODULE_CACHE_TTL: Duration = Duration::from_millis(250);
/// How long a container toolchain's tool may take to answer `--version`: the image's first
/// `docker run` may pull, but a daemon that hangs must not hold the settings page.
const CONTAINER_TOOL_TIMEOUT: Duration = Duration::from_secs(30);
type MavenModuleCache = HashMap<String, (Instant, Vec<ide_build::maven::ModulePom>)>;
static MAVEN_MODULES: OnceLock<Mutex<MavenModuleCache>> = OnceLock::new();

fn plan_settings(root: &Path, settings: &Settings) -> compile::PlanSettings {
    compile::PlanSettings {
        cmake: ide_run::cmake_profiles(root, &settings.cmake, &settings.toolchains).and_then(|p| p.into_iter().next()),
        auto_discover_maven: settings.languages.java.maven.auto_discover,
    }
}

/// The Maven modules a POM of `scope` can name: its own project's first, then the window's.
fn maven_modules(project: &Project, scope: &workspace::Scope) -> Vec<ide_build::maven::ModulePom> {
    if scope.root == project.root {
        return scope_maven_modules(scope);
    }
    let window = workspace::Scope {
        root: project.root.clone(),
        cache: project.build_cache_dir(),
        settings: project.settings.effective(),
        others: scope.others.clone(),
    };
    let (mut modules, others) = rayon::join(|| scope_maven_modules(scope), || scope_maven_modules(&window));
    modules.extend(others);
    modules
}

fn scope_maven_modules(scope: &workspace::Scope) -> Vec<ide_build::maven::ModulePom> {
    let options = pom_navigation_options(scope, &scope.root);
    let key = format!(
        "{}\0{:?}\0{:?}\0{:?}\0{:?}",
        scope.root.display(),
        scope.cache,
        scope.settings.languages.java.maven,
        options.profiles,
        options.jdk_version
    );
    let cache = MAVEN_MODULES.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((_at, modules)) = cache.lock().ok().and_then(|mut cache| {
        let fresh = cache.get(&key).filter(|(at, _)| at.elapsed() < MAVEN_MODULE_CACHE_TTL).cloned();
        if fresh.is_none() {
            cache.remove(&key);
        }
        fresh
    }) {
        return modules;
    }
    let modules = load_declared(scope)
        .maven
        .unwrap_or_default()
        .projects
        .into_iter()
        .map(|p| ide_build::maven::ModulePom {
            group_id: p.group_id,
            artifact_id: p.artifact_id,
            version: p.version,
            pom: scope.root.join(&p.pom),
        })
        .collect::<Vec<_>>();
    if let Ok(mut cache) = cache.lock() {
        cache.insert(key, (Instant::now(), modules.clone()));
    }
    modules
}

/// The build model with the launch settings applied: the JDK (`JAVA_HOME`), and
/// the Maven home and options from Settings › Maven.
pub(crate) fn load(scope: &workspace::Scope) -> BuildModel {
    apply_build_settings(scope, load_synced(scope))
}

/// Finalize a model already read in this request, with no second POM scan.
fn apply_build_settings(scope: &workspace::Scope, mut model: BuildModel) -> BuildModel {
    let (root, settings) = (&*scope.root, &scope.settings);
    let jdk = ide_sdk::apply::project_jdk(root, settings);
    if let Some(m) = &mut model.maven {
        let mvn = ide_sdk::apply::maven_command(root, settings);
        let options = ide_sdk::apply::maven_options(root, settings);
        for p in &mut m.projects {
            p.env = ide_sdk::apply::maven_build_env(root, settings, p.java_version);
            if let Some(mvn) = &mvn {
                p.command = mvn.to_string_lossy().into_owned();
            }
            p.options = options.clone();
        }
    }
    for g in &mut model.gradle {
        g.command = ide_sdk::apply::gradle_command(root, &root.join(&g.dir), settings).to_string_lossy().into_owned();
        g.env = ide_sdk::apply::gradle_build_env(root, &root.join(&g.dir), &g.command, settings, g.java_version);
        // A build outside the project folder doesn't get the project's environment by its folder.
        if !root.join(&g.dir).starts_with(root) {
            for (name, value) in ide_core::project_env::android_vars(root) {
                g.env.entry(name.into()).or_insert_with(|| value.to_string_lossy().into_owned());
            }
        }
    }
    if let Some(sbt) = ide_sdk::apply::sbt_command(root, settings) {
        for b in &mut model.sbt {
            b.command = sbt.to_string_lossy().into_owned();
        }
    }
    // A failed sync of a project no installed JDK can build says so first (with a Download JDK action).
    let missing = |release: Option<u32>| match jdk {
        Some(_) => None,
        None => ide_sdk::java::missing_jdk_message(&ide_sdk::java::installed_jdks(), release),
    };
    let explain = |error: &mut Option<String>, hint: Option<String>| {
        if let (Some(e), Some(hint)) = (error.as_mut(), hint) {
            *e = format!("{hint}\n{e}");
        }
    };
    if let Some(m) = &mut model.maven
        && m.sync_error.is_some()
    {
        let hint = if settings.languages.java.maven.runner_jre.trim().is_empty() {
            m.projects.iter().find_map(|p| missing(p.java_version))
        } else {
            None
        };
        explain(&mut m.sync_error, hint);
    }
    for g in &mut model.gradle {
        if g.sync_error.is_some() {
            let hint =
                if settings.languages.java.gradle.jvm.trim().is_empty() { missing(g.java_version) } else { None };
            explain(&mut g.sync_error, hint);
        }
    }
    model
}

pub(crate) fn skip_build_dir<'a>(root: &'a Path, settings: &'a Settings) -> impl Fn(&Path) -> bool + 'a {
    let excludes = std::cell::LazyCell::new(|| ide_vfs::ExcludeMatcher::new(&settings.exclude_globs()));
    move |dir| dir.strip_prefix(root).is_ok_and(|rel| excludes.is_excluded(rel))
}

pub(super) fn has_maven_projects(root: &Path, settings: &Settings) -> bool {
    ide_build::maven::has_projects_skipping(root, &settings.languages.java.maven, skip_build_dir(root, settings))
}

/// The workspace model a reload publishes. Without its reply (`skip_model`), the members the
/// reload did not run, and offline the reloaded one too (no snapshot sources to refresh), need
/// only what publishing reads of them: their declared Maven projects.
fn published_model(
    root: &Path,
    scopes: &[workspace::Scope],
    tool: BuildTool,
    build_dir: Option<&str>,
    offline: bool,
    skip_model: bool,
) -> BuildModel {
    if !skip_model || tool != BuildTool::Maven {
        return workspace::load_scopes(root, scopes);
    }
    workspace::load_scopes_with(root, scopes, |scope| {
        if !offline && workspace::selected(scope, root, tool, build_dir) { load(scope) } else { load_declared(scope) }
    })
}

/// The Maven projects of [`load`] as their POMs declare them, without cached sync results or
/// launch settings.
fn load_declared(scope: &workspace::Scope) -> BuildModel {
    let (root, settings) = (&*scope.root, &scope.settings);
    BuildModel {
        maven: ide_build::load_declared_maven(
            root,
            &scope.cache,
            ide_sdk::apply::maven_local_repository(root, settings),
            &settings.languages.java.maven,
            maven_jdk_version(root, settings),
            &scope.others,
            skip_build_dir(root, settings),
        ),
        ..BuildModel::default()
    }
}

/// The build model as [`sync_options`] syncs it: a load that differs in the JDK or the linked
/// projects finds its own last sync out of date.
pub(super) fn load_synced(scope: &workspace::Scope) -> BuildModel {
    let (root, settings) = (&*scope.root, &scope.settings);
    ide_build::load_linked_with_jdk(
        root,
        &scope.cache,
        ide_sdk::apply::maven_local_repository(root, settings),
        &settings.languages.java.maven,
        &settings.languages.java.gradle,
        &settings.languages.sbt,
        maven_jdk_version(root, settings),
        &settings.languages.android.build_variants,
        &scope.others,
        skip_build_dir(root, settings),
    )
}

/// Report directories are searched only in the projects of the launched build, not
/// every nested build under the opened project. Maven's reactor may include siblings.
pub(super) fn junit_report_modules(scope: &workspace::Scope, cwd: &Path, tool: BuildTool) -> Vec<PathBuf> {
    let cwd = ide_core::project_roots::resolve(&scope.root, cwd);
    match tool {
        BuildTool::Maven => {
            let activation = ide_build::maven::ProfileActivation::new(
                &scope.root,
                &scope.settings.languages.java.maven,
                &ide_build::maven_profiles(&scope.cache),
                maven_jdk_version(&scope.root, &scope.settings),
            );
            ide_build::maven::reactor_member_dirs(&cwd, &activation)
        }
        BuildTool::Gradle => {
            let model = load_synced(scope);
            model
                .gradle_for_module(&scope.root, &cwd)
                .into_iter()
                .flat_map(|build| build.projects.iter().map(|p| scope.root.join(&p.dir)))
                .collect()
        }
    }
}

/// The JDK `<activation><jdk>` profiles are matched against.
pub(super) fn maven_jdk_version(root: &Path, settings: &Settings) -> Option<String> {
    let jdk = ide_sdk::apply::maven_jdk(root, settings, None)?;
    let release = std::fs::read_to_string(jdk.home.join("release")).unwrap_or_default();
    if let Some(version) = release.lines().find_map(|line| line.trim().strip_prefix("JAVA_VERSION=")) {
        let version = version.trim().trim_matches('"');
        if !version.is_empty() {
            return Some(version.to_owned());
        }
    }

    // Older JDKs may expose only the specification version in `rt.jar`.
    Some(if jdk.major <= 8 { format!("1.{}", jdk.major) } else { jdk.major.to_string() })
}

fn sync_options(scope: &workspace::Scope, current: &BuildModel, offline: bool, profiles: &[String]) -> SyncOptions {
    let (root, settings) = (&*scope.root, &scope.settings);
    let env = current
        .maven
        .as_ref()
        .and_then(|m| m.projects.iter().find(|p| !p.env.is_empty()))
        .map(|p| p.env.clone())
        .unwrap_or_default();
    SyncOptions {
        offline,
        profiles: profiles.to_vec(),
        env,
        jdk_version: maven_jdk_version(root, settings),
        maven_command: ide_sdk::apply::maven_command(root, settings).map(|p| p.to_string_lossy().into_owned()),
        maven_options: ide_sdk::apply::maven_options(root, settings),
        maven_settings: settings.languages.java.maven.clone(),
        maven_repo: ide_sdk::apply::maven_local_repository(root, settings),
        others: scope.others.clone(),
        gradle_command: None,
        changed_only: false,
    }
}

/// POM navigation follows the same profile choices as the last Maven sync and
/// resolves JDK-activated profiles with the project's selected Maven runtime. `dir` is where Maven
/// runs for the POM ([`workspace::maven_dir`]).
pub(super) fn pom_navigation_options(scope: &workspace::Scope, dir: &Path) -> PomNavigationOptions {
    let maven = &scope.settings.languages.java.maven;
    // A relative file in Settings is in the project's folder, the one `-s` names in Maven's.
    let settings_dir = if maven.user_settings.trim().is_empty() { dir } else { &scope.root };
    let mut profiles = ide_build::maven::ProfileActivation::new(settings_dir, maven, &[], None).profiles;
    for profile in ide_build::maven_profiles(&scope.cache) {
        if !profiles.contains(&profile) {
            profiles.push(profile);
        }
    }
    PomNavigationOptions {
        local_repo: ide_sdk::apply::maven_local_repository_in(&scope.root, dir, &scope.settings)
            .or_else(ide_build::maven::default_local_repo),
        profiles,
        jdk_version: maven_jdk_version(&scope.root, &scope.settings),
    }
}

/// The toolchain a CMake profile names, resolved at launch time. A name that no longer exists
/// is an error: falling back to the default toolchain would build with another one, or on this
/// machine, without saying so.
pub(super) fn cmake_toolchain<'a>(
    settings: &'a Settings,
    name: Option<&str>,
) -> IdeResult<Option<&'a ide_core::settings::Toolchain>> {
    if let Some(name) = name
        && ide_run::cmake_toolchain::missing(&settings.toolchains, name)
    {
        return Err(ide_core::IdeError::not_found(format!(
            "Toolchain '{name}' no longer exists; choose one in Settings › Toolchains"
        )));
    }
    Ok(ide_run::cmake_toolchain::find(&settings.toolchains, name.unwrap_or_default()))
}

/// Adds a CMake toolchain's environment under `env`: its environment file's variables, and
/// vcvarsall's when it is a Visual Studio toolchain. `Some(name)` is the toolchain of a profile
/// (empty = the default); `None` is a configuration of a build directory the IDE found itself
/// (no profiles), which gets only the default toolchain's environment file.
pub(super) fn apply_cmake_toolchain_env(
    env: &mut std::collections::BTreeMap<String, String>,
    settings: &Settings,
    name: Option<&str>,
) -> IdeResult<()> {
    let Some(toolchain) = cmake_toolchain(settings, name)? else {
        return Ok(());
    };
    // The environment file first: what it sets wins over vcvarsall's.
    ide_sdk::env_script::apply_toolchain(env, toolchain)?;
    if name.is_some() && toolchain.kind == ide_core::settings::ToolchainKind::VisualStudio {
        ide_sdk::msvc::apply_toolchain(env, toolchain)?;
        if !env.contains_key("CMAKE_GENERATOR")
            && std::env::var_os("CMAKE_GENERATOR").is_none()
            && let Some(generator) =
                env.get("VisualStudioVersion").and_then(|v| ide_run::cmake_toolchain::visual_studio_generator(v))
        {
            env.insert("CMAKE_GENERATOR".into(), generator.into());
        }
    }
    Ok(())
}

/// The toolchain a CMake configuration names, for [`apply_cmake_toolchain_env`]: `None` inside
/// for one of a build directory found without profiles; `None` for a configuration of no CMake build.
pub(super) fn cmake_toolchain_of(config: &ide_run::RunConfig) -> Option<Option<&str>> {
    match config.extras.params.get("cmakeToolchain") {
        Some(name) => Some(Some(name.as_str())),
        None if config.id.starts_with("cmake:") => Some(None),
        None => None,
    }
}

/// Applies a CMake configuration's toolchain environment. It runs here, at launch time, not
/// during detection.
pub(super) fn apply_cmake_toolchain(config: &mut ide_run::RunConfig, settings: &Settings) -> IdeResult<()> {
    let Some(name) = cmake_toolchain_of(config).map(|n| n.map(str::to_owned)) else { return Ok(()) };
    apply_cmake_toolchain_env(&mut config.env, settings, name.as_deref())
}

/// The Docker toolchain a CMake profile names (`None` = the default one), when it is one: a
/// build in it happens in a container, so what it produces stays there.
pub(super) fn cmake_container<'a>(
    settings: &'a Settings,
    name: Option<&str>,
) -> IdeResult<Option<&'a ide_core::settings::Toolchain>> {
    Ok(cmake_toolchain(settings, name)?.filter(|t| t.kind == ide_core::settings::ToolchainKind::Docker))
}

/// Runs a CMake configuration in its profile's container when its toolchain is a Docker one:
/// the binary a build there produced is only runnable there.
pub(super) fn wrap_cmake_container(
    config: &mut ide_run::RunConfig,
    root: &Path,
    settings: &Settings,
    toolchain: &str,
    docker_dir: &Path,
) -> IdeResult<()> {
    container::Containers::new(settings, root, docker_dir).config(config, toolchain)
}

/// Build Project of a CMake project builds with its active profile, so with that profile's
/// toolchain environment; without profiles, with the default toolchain's environment file. A
/// profile on a Docker toolchain builds in that toolchain's container.
fn apply_cmake_profile_toolchain(
    plan: &mut compile::BuildPlan,
    root: &Path,
    settings: &Settings,
    docker_dir: &Path,
) -> IdeResult<()> {
    if plan.system != compile::BuildSystem::CMake {
        return Ok(());
    }
    let profile = ide_run::cmake_profiles(root, &settings.cmake, &settings.toolchains).map(|p| p.into_iter().next());
    let name = match &profile {
        Some(Some(profile)) => Some(profile.toolchain.as_str()),
        Some(None) => return Ok(()),
        None => None,
    };
    let mut containers = container::Containers::new(settings, root, docker_dir);
    for step in &mut plan.steps {
        apply_cmake_toolchain_env(&mut step.env, settings, name)?;
        containers.step(step, name.unwrap_or_default())?;
    }
    Ok(())
}

/// Build and Run use the same selected toolchain and module-local runtime discovery.
fn prepare_plan(
    mut plan: compile::BuildPlan,
    root: &Path,
    settings: &Settings,
    docker_dir: &Path,
) -> IdeResult<compile::BuildPlan> {
    if plan.system == compile::BuildSystem::CMake {
        apply_cmake_profile_toolchain(&mut plan, root, settings, docker_dir)?;
        return Ok(plan);
    }
    let kind = match plan.system {
        compile::BuildSystem::Cargo => "cargo",
        compile::BuildSystem::Go => "go",
        compile::BuildSystem::TypeScript => "npm",
        _ => return Ok(plan),
    };
    for step in &mut plan.steps {
        let mut config = ide_run::RunConfig {
            id: String::new(),
            name: String::new(),
            kind: kind.into(),
            command: step.program.clone(),
            args: step.args.clone(),
            cwd: Some(step.cwd.clone().into()),
            env: step.env.clone(),
            detected: true,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        };
        config.extras.module = Some(ide_core::ipc_path::to_ipc(&step.cwd));
        // go_steps sets a default workspace for out-of-tree members. Keep explicit overrides.
        if kind == "go"
            && config.env.contains_key("GOWORK")
            && (settings.languages.go.modules.env.get("GOWORK").is_some_and(|v| !v.trim().is_empty())
                || ide_core::process::host_var_os_in(&step.cwd, "GOWORK").is_some())
        {
            config.env.remove("GOWORK");
        }
        ide_sdk::apply::apply_to_run_configs(std::slice::from_mut(&mut config), root, settings);
        if kind == "go" {
            config.extras.params.insert("useTags".into(), "true".into());
            ide_sdk::go::check_run_sdk(root, &config)?;
            ide_sdk::go::apply_to_run(&mut config, &settings.languages.go.build_tags);
        }
        step.program = config.command;
        step.args = config.args;
        step.env = config.env;
    }
    Ok(plan)
}

/// Settings › Toolchains for a Docker toolchain: each tool is asked inside the image, by the
/// name a build there would use, so the answer is the one a build gets.
fn check_container_toolchain(
    toolchain: &ide_core::settings::Toolchain,
    docker_dir: &Path,
) -> IdeResult<ToolchainCheck> {
    let exec = match container::toolchain_exec(toolchain, docker_dir) {
        Ok(exec) => exec,
        // No image or no daemon: the page shows it under each tool, where a tool is edited.
        Err(e) => return Ok(check_problems(&e.message)),
    };
    let tools = ide_run::cmake_toolchain::tools(toolchain);
    let chosen = |key: &str| -> Option<String> {
        match key {
            "cmake" => tools.cmake.as_ref().map(|p| p.to_string_lossy().into_owned()),
            "buildTool" => tools.build_tool.clone(),
            "cCompiler" => tools.c_compiler.clone(),
            "cxxCompiler" => tools.cxx_compiler.clone(),
            _ => tools.debugger.as_ref().map(|p| p.to_string_lossy().into_owned()),
        }
    };
    let mut out = ToolchainCheck::new();
    for (key, fallbacks) in ide_run::cmake_toolchain::FALLBACKS {
        // Nothing debugs in the container yet, so its debugger is not asked for.
        if key == "debugger" {
            continue;
        }
        let name = chosen(key).or_else(|| fallbacks.first().map(|n| (*n).to_owned()));
        out.insert(key.into(), check_container_tool(&exec, name));
    }
    Ok(out)
}

/// Every tool of a toolchain with the same `problem`, for a toolchain that cannot be checked at
/// all (no image, no docker CLI, a daemon elsewhere).
fn check_problems(problem: &str) -> ToolchainCheck {
    ide_run::cmake_toolchain::FALLBACKS
        .iter()
        .map(|(key, _)| ((*key).to_owned(), ToolCheck { problem: Some(problem.to_owned()), ..Default::default() }))
        .collect()
}

/// The `--version` of a tool of a containerized toolchain, or why the image cannot run it.
fn check_container_tool(exec: &ide_core::container::ContainerExec, name: Option<String>) -> ToolCheck {
    let Some(name) = name else {
        return ToolCheck { problem: Some("Not found".into()), ..Default::default() };
    };
    let shown = Some(name.clone());
    let launched = exec.probe(&name, Path::new("/"), &ide_core::container::unique_name());
    let mut command = std::process::Command::new(&launched.program);
    command.args(&launched.args).envs(&launched.env);
    // Bounded as a tool on this machine is: an image that pulls, or a daemon that hangs, must
    // not hold the settings page's check open.
    let out =
        match ide_core::cli_process::CliTool::new("docker", ide_core::cli_process::Decoding::ToolOutput).run(
            command,
            CONTAINER_TOOL_TIMEOUT,
            None,
        ) {
            Ok(out) => out,
            Err(e) => {
                // Killing `docker run` leaves the container: it is removed, as a cancelled build's is.
                if let Some(cleanup) = &launched.cleanup {
                    let mut command = std::process::Command::new(&cleanup.program);
                    command.args(&cleanup.args).envs(&cleanup.env);
                    let _ = ide_core::cli_process::CliTool::new("docker", ide_core::cli_process::Decoding::ToolOutput)
                        .run(command, CONTAINER_TOOL_TIMEOUT, None);
                }
                return ToolCheck { path: shown, problem: Some(e.message), ..Default::default() };
            }
        };
    let text = out.stdout + &out.stderr;
    let version = text.lines().map(str::trim).find(|l| !l.is_empty()).map(String::from);
    // `docker run` itself fails when it cannot start the command, so its message explains it.
    if out.success {
        return ToolCheck { path: shown, version, problem: None };
    }
    // The image has no such program: docker says so at length, with the message a build gets.
    if text.contains("executable file not found in $PATH") {
        let problem = "Not found in the image".to_owned();
        return ToolCheck { path: shown, version: None, problem: Some(problem) };
    }
    let problem = text.lines().map(str::trim).find(|l| !l.is_empty()).map(String::from).or(Some("Not found".into()));
    ToolCheck { path: shown, version: None, problem }
}

/// The [`Project::build_problems`] key of the builds of Android modules, from the Build window and
/// from Gradle runs: each replaces the problems of the one before.
pub(crate) const GRADLE_PROBLEMS: &str = "gradle";

/// Clears what builds of Android modules in `root`, the window's project or a workspace member,
/// reported once its last sync has none: later builds there don't report to [`GRADLE_PROBLEMS`],
/// so they would not replace it.
pub(crate) fn clear_stale_android_problems(
    project: &Project,
    root: &Path,
    builds: &[ide_build::ReportedBuild],
    sink: &ide_core::SharedSink,
) {
    if !project.build_problems.started(GRADLE_PROBLEMS)
        || builds.iter().any(|b| b.projects.iter().any(|p| p.android.is_some()))
    {
        return;
    }
    let member = (root != project.root).then_some(root);
    // The folder of a workspace is no project itself: its members are synced and cleared.
    if member.is_none() && !matches!(ide_workspace::workspace::Workspace::load(&project.root), Ok(None)) {
        return;
    }
    project.build_problems.clear(member, GRADLE_PROBLEMS, compile::DIAGNOSTICS_SOURCE, sink);
}

/// `plan` with the Android modules of the last Gradle sync of `root`, whose builds print more than
/// compiler messages (resources, manifests, R8).
fn with_android(
    mut plan: compile::BuildPlan,
    project: &Project,
    root: &Path,
    cache: &Path,
    settings: &Settings,
) -> compile::BuildPlan {
    if plan.system != compile::BuildSystem::Gradle && !project.build_problems.started(GRADLE_PROBLEMS) {
        return plan;
    }
    let builds = ide_build::reported_gradle_builds(root, cache, &settings.languages.java.gradle);
    clear_stale_android_problems(project, root, &builds, &project.sink);
    if plan.system == compile::BuildSystem::Gradle {
        plan.add_android(&builds);
    }
    plan
}

/// `model` building with the Maven options of the last sync (`-o` and `-P`), as Maven runs from
/// the tool window do.
pub(in crate::ops) fn with_maven_sync_options(mut model: BuildModel, cache: &Path) -> BuildModel {
    if let Some(m) = &mut model.maven {
        let offline = ide_build::maven_offline(cache);
        let profiles = ide_build::maven_profiles(cache);
        let profile_arg = (!profiles.is_empty()).then(|| format!("-P{}", profiles.join(",")));
        if offline || profile_arg.is_some() {
            for p in &mut m.projects {
                if offline && !p.options.iter().any(|o| matches!(o.as_str(), "-o" | "--offline")) {
                    p.options.push("-o".into());
                }
                if let Some(arg) = &profile_arg {
                    p.options.push(arg.clone());
                }
            }
        }
    }
    model
}

/// Maven and Gradle projects of the window's project, from the build files plus the last sync.
#[command(trust = trusted)]
pub async fn build_model(host: &Host, window: &str) -> IdeResult<BuildModel> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let config = host.config_dir.clone();
    blocking(move || load_project(&project, &config)).await
}

/// The project's build model. Each load hands the source encodings of its Maven modules
/// to the document layer and keeps where Maven runs for each POM, so the editor follows the
/// POMs as they are now.
fn load_project(project: &Project, config: &Path) -> IdeResult<BuildModel> {
    let load = project.maven_dirs.write().begin();
    let model = workspace::load_project(project, config)?;
    apply_maven_model(project, load, &model);
    Ok(model)
}

/// The source encodings, and where Maven runs for each POM, for a project that is opening. A project without a Maven build
/// has none, so its build model is not loaded for them.
pub(crate) fn load_source_encodings(project: &Project, config: &Path) -> IdeResult<()> {
    let load = project.maven_dirs.write().begin();
    let scopes = workspace::scopes(project, config)?;
    if scopes.iter().any(|s| has_maven_projects(&s.root, &s.settings)) {
        apply_maven_model(project, load, &workspace::load_scopes(&project.root, &scopes));
    }
    Ok(())
}

/// Publishes `model`, read by the `load` that [`MavenDirs::begin`](crate::project::MavenDirs::begin) counted.
fn apply_maven_model(project: &Project, load: u64, model: &BuildModel) {
    let dirs = model.maven.as_ref().map(|m| ide_build::maven::reactor_dirs(m, &project.root));
    project.maven_dirs.write().publish(load, dirs.unwrap_or_default());
    project.documents.set_pom_encodings(source_encoding::pom_encodings(&project.root, model));
}

/// Settings › Build Tools › Maven: the local repository the field's placeholder shows — the one the
/// project's Maven options name (`.mvn/maven.config`, `.mvn/jvm.config`, `MAVEN_OPTS`), else
/// the `<localRepository>` of the user settings file (the configured one, else the one `-s` in
/// `.mvn/maven.config` names, else `~/.m2/settings.xml`), then of the Maven home's global `conf/settings.xml`, then
/// `~/.m2/repository`. Reads files only; `home` may name `bin` or the `mvn` executable.
#[command(trust = always)]
pub async fn maven_local_repository(
    host: &Host,
    window: &str,
    home: Option<String>,
    user_settings: Option<String>,
) -> IdeResult<Option<String>> {
    let root = host.project(window)?.root.clone();
    let settings =
        ide_core::settings::MavenSettings { user_settings: user_settings.unwrap_or_default(), ..Default::default() };
    blocking(move || {
        let user = user_settings_file(&root, &settings);
        let global = home
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(maven_installation_root)
            .map(|h| h.join("conf").join("settings.xml"));
        let repository = ide_sdk::apply::project_maven_repository(&root)
            .or_else(|| user.and_then(|settings| local_repository_of(&settings)))
            .or_else(|| global.and_then(|settings| local_repository_of(&settings)))
            .or_else(default_local_repo);
        Ok(repository.map(|p| ide_core::ipc_path::to_ipc(&p)))
    })
    .await
}

/// Open settings.xml: the user `settings.xml` this project's Maven runs read — Settings › Maven ›
/// User settings file, else the one `-s` in `.mvn/maven.config` names, else `~/.m2/settings.xml`.
/// The file may not exist yet.
#[command(trust = always)]
pub async fn maven_user_settings_file(host: &Host, window: &str) -> IdeResult<Option<String>> {
    let project = host.project(window)?;
    let root = project.root.clone();
    let settings = project.settings.effective();
    blocking(move || {
        Ok(user_settings_file(&root, &settings.languages.java.maven).map(|p| ide_core::ipc_path::to_ipc(&p)))
    })
    .await
}

/// The Maven installation `home` names: a path to `bin`, `bin/mvn(.cmd|.bat)` or `mvn`
/// itself is reduced to the installation root. Either separator is accepted, so a Windows
/// path is reduced on any host.
fn maven_installation_root(home: &str) -> PathBuf {
    let mut root = home.trim().trim_end_matches(['/', '\\']);
    fn last(s: &str) -> String {
        s.rsplit(['/', '\\']).next().unwrap_or(s).to_ascii_lowercase()
    }
    fn parent(s: &str) -> &str {
        s.rfind(['/', '\\']).map_or("", |i| &s[..i])
    }
    if matches!(last(root).as_str(), "bin" | "mvn" | "mvn.cmd" | "mvn.bat") {
        root = parent(root);
        if last(root) == "bin" {
            root = parent(root);
        }
    }
    PathBuf::from(root)
}

/// Settings › CMake and the toolbar switcher: every profile, saved ones then presets (with
/// whether each is enabled), and why the presets file cannot be read, if it cannot.
#[derive(Clone, Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CMakeProfileList {
    pub profiles: Vec<ide_core::settings::CMakeProfile>,
    pub presets_error: Option<String>,
}

/// The Android modules of the last Gradle sync with their build variants, for the Build Variant
/// chooser and the Android run / test configurations. Reading the sync's cache runs nothing.
#[command(trust = always)]
pub async fn android_modules(host: &Host, window: &str) -> IdeResult<Vec<ide_build::android::AndroidModule>> {
    let project = host.project(window)?;
    let (root, cache, settings) = (project.root.clone(), project.build_cache_dir(), project.settings.effective());
    blocking(move || Ok(ide_build::android_modules(&root, &cache, &settings))).await
}

/// The project's Android SDK and what it lacks (Settings › Languages & Frameworks › Android).
/// Only reads files.
#[command(trust = always)]
pub async fn android_sdk_status(host: &Host, window: &str) -> IdeResult<crate::android_env::AndroidSdkStatus> {
    let project = host.project(window)?;
    blocking(move || {
        // An `.envrc` still loading may name the SDK.
        ide_core::project_env::wait(&project.root, &ide_core::CancellationToken::new());
        Ok(crate::android_env::status(&project))
    })
    .await
}

/// Reading the profiles runs nothing, so an untrusted project lists them too.
#[command(trust = always)]
pub async fn cmake_profiles(host: &Host, window: &str) -> IdeResult<CMakeProfileList> {
    let project = host.project(window)?;
    let (root, settings) = (project.root.clone(), project.settings.effective());
    blocking(move || {
        let presets_error = if settings.cmake.ignore_presets { None } else { ide_run::cmake_presets(&root).err() };
        Ok(CMakeProfileList { profiles: ide_run::cmake_listed_profiles(&root, &settings.cmake), presets_error })
    })
    .await
}

/// Settings › CMake › Cache variables: the `CMakeCache.txt` of `build_dir` (relative to the
/// project, or absolute), empty while that directory is not configured. Reading runs nothing.
#[command(trust = always)]
pub async fn cmake_cache(
    host: &Host,
    window: &str,
    build_dir: String,
) -> IdeResult<Vec<ide_run::cmake_cache::CacheEntry>> {
    let root = host.project(window)?.root.clone();
    blocking(move || {
        let cache = root.join(build_dir.trim()).join("CMakeCache.txt");
        Ok(std::fs::read_to_string(cache).map(|text| ide_run::cmake_cache::parse(&text)).unwrap_or_default())
    })
    .await
}

/// Build › CMake › Reset Cache and Reload: deletes `CMakeCache.txt` and `CMakeFiles` of `build_dir`
/// (relative to the project, or absolute) for good — they are build output, so neither the Trash
/// nor Local History keeps them — and returns the build type the cache held (empty when none), for
/// the configure that follows to keep it. Nothing else in the directory is touched.
#[command(trust = trusted)]
pub async fn cmake_reset_cache(host: &Host, window: &str, build_dir: String) -> IdeResult<String> {
    let root = host.project(window)?.root.clone();
    blocking(move || reset_cmake_cache(&root.join(build_dir.trim()))).await
}

fn reset_cmake_cache(build: &std::path::Path) -> IdeResult<String> {
    let cache = build.join("CMakeCache.txt");
    let build_type = std::fs::read_to_string(&cache)
        .ok()
        .and_then(|text| ide_run::cmake_cache::parse(&text).into_iter().find(|e| e.name == "CMAKE_BUILD_TYPE"))
        .map(|e| e.value)
        .unwrap_or_default();
    let gone = |r: std::io::Result<()>| match r {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(ide_core::IdeError::from(e)),
        _ => Ok(()),
    };
    gone(std::fs::remove_file(&cache))?;
    gone(std::fs::remove_dir_all(build.join("CMakeFiles")))?;
    Ok(build_type)
}

/// One tool of a toolchain as Settings › Toolchains shows it: the executable used (chosen, from the
/// MinGW directory, else found on `PATH`) and its version, or why it cannot be used.
#[derive(Clone, Debug, Default, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ToolCheck {
    pub path: Option<String>,
    pub version: Option<String>,
    pub problem: Option<String>,
}

/// Each tool of a toolchain, keyed as the toolchain's fields (`cmake`, `buildTool`, `cCompiler`,
/// `cxxCompiler`, `debugger`).
pub type ToolchainCheck = std::collections::BTreeMap<String, ToolCheck>;

async fn check_tool(path: Option<std::path::PathBuf>) -> ToolCheck {
    let Some(path) = path else {
        return ToolCheck { problem: Some("Not found".into()), ..Default::default() };
    };
    let shown = Some(path.to_string_lossy().into_owned());
    if !path.is_file() {
        return ToolCheck { path: shown, problem: Some("Not found".into()), ..Default::default() };
    }
    let command = match ide_core::process::prepare_tool_async(std::process::Command::new(&path), None).await {
        Ok(cmd) => cmd,
        Err(e) => return ToolCheck { path: shown, problem: Some(e.to_string()), ..Default::default() },
    };
    let mut command = tokio::process::Command::from(command);
    command.arg("--version").stdin(std::process::Stdio::null()).kill_on_drop(true);
    match tokio::time::timeout(std::time::Duration::from_secs(5), command.output()).await {
        Ok(Ok(output)) => {
            let text = String::from_utf8_lossy(&output.stdout).into_owned() + &String::from_utf8_lossy(&output.stderr);
            let version = text.lines().map(str::trim).find(|l| !l.is_empty()).map(String::from);
            ToolCheck { path: shown, version, problem: None }
        }
        Ok(Err(e)) => ToolCheck { path: shown, problem: Some(e.to_string()), ..Default::default() },
        Err(_) => ToolCheck { path: shown, problem: Some("No answer to --version".into()), ..Default::default() },
    }
}

/// Settings › Toolchains: which executable each tool of `toolchain` resolves to, and its version.
/// Only `--version` runs; the settings are IDE-wide, so no project needs to be trusted.
#[command(trust = always)]
pub async fn toolchain_check(host: &Host, toolchain: ide_core::settings::Toolchain) -> IdeResult<ToolchainCheck> {
    if toolchain.kind == ide_core::settings::ToolchainKind::Docker {
        let docker_dir = host.data_dir.clone();
        return blocking(move || check_container_toolchain(&toolchain, &docker_dir)).await;
    }
    let tools = ide_run::cmake_toolchain::tools(&toolchain);
    let chosen = |key: &str| -> Option<std::path::PathBuf> {
        match key {
            "cmake" => tools.cmake.clone(),
            "buildTool" => tools.build_tool.clone().map(Into::into),
            "cCompiler" => tools.c_compiler.clone().map(Into::into),
            "cxxCompiler" => tools.cxx_compiler.clone().map(Into::into),
            _ => tools.debugger.clone(),
        }
    };
    let system_path = ide_core::tool_path::search_path();
    // The tools are looked up on the PATH the toolchain's environment file and vcvarsall set up.
    let visual_studio = toolchain.kind == ide_core::settings::ToolchainKind::VisualStudio;
    let toolchain_path = if visual_studio || !toolchain.environment_file.trim().is_empty() {
        let tc = toolchain.clone();
        blocking(move || {
            let mut env = std::collections::BTreeMap::new();
            let _ = ide_sdk::env_script::apply_toolchain(&mut env, &tc);
            if visual_studio {
                let _ = ide_sdk::msvc::apply_toolchain(&mut env, &tc);
            }
            Ok(env.into_iter().find(|(name, _)| name.eq_ignore_ascii_case("path")).map(|(_, v)| v))
        })
        .await?
    } else {
        None
    };
    let search = match (&tools.path, toolchain_path) {
        (Some(bin), _) => std::env::join_paths(std::iter::once(bin.clone()).chain(std::env::split_paths(&system_path)))
            .unwrap_or_else(|_| system_path.clone()),
        (None, Some(path)) => std::ffi::OsString::from(path),
        (None, None) => system_path.clone(),
    };
    let fallbacks = if toolchain.kind == ide_core::settings::ToolchainKind::VisualStudio {
        ide_run::cmake_toolchain::VISUAL_STUDIO_FALLBACKS
    } else {
        ide_run::cmake_toolchain::FALLBACKS
    };
    let mut out = ToolchainCheck::new();
    for (key, names) in fallbacks {
        let path = chosen(key)
            .map(|p| {
                // A bare name ("clang++") is looked up like CMake would.
                if p.components().count() == 1 {
                    ide_core::process::find_executable(&p.to_string_lossy(), &search).unwrap_or(p)
                } else {
                    p
                }
            })
            .or_else(|| names.iter().find_map(|n| ide_core::process::find_executable(n, &search)));
        out.insert(key.into(), check_tool(path).await);
    }
    Ok(out)
}

/// Settings › Toolchains: toolchains for the MinGW / MSYS2 and Visual Studio installs found (Windows).
#[command(trust = always)]
pub async fn toolchains_detect() -> IdeResult<Vec<ide_core::settings::Toolchain>> {
    blocking(|| {
        let mut found: Vec<_> = ide_run::cmake_toolchain::detect_mingw()
            .into_iter()
            .map(|dir| {
                let name = match dir.parent().and_then(|p| p.file_name()) {
                    // MSYS2 environments: "MSYS2 ucrt64".
                    Some(parent) if parent.to_string_lossy().starts_with("msys") => {
                        format!("MSYS2 {}", dir.file_name().unwrap_or_default().to_string_lossy())
                    }
                    _ => format!("MinGW ({})", dir.display()),
                };
                ide_core::settings::Toolchain {
                    name,
                    kind: ide_core::settings::ToolchainKind::MinGw,
                    path: dir.to_string_lossy().into_owned(),
                    ..Default::default()
                }
            })
            .collect();
        found.extend(ide_sdk::msvc::detect_toolchains());
        Ok(found)
    })
    .await
}

fn linked_gradle_paths(root: &Path, settings: &Settings, paths: &[String], link: bool) -> IdeResult<Vec<String>> {
    let gradle = &settings.languages.java.gradle;
    let existing = gradle.linked_projects.clone().unwrap_or_else(|| {
        ide_build::gradle::load_linked_skipping(root, gradle, skip_build_dir(root, settings))
            .into_iter()
            .map(|g| g.dir)
            .collect()
    });
    let mut linked = Vec::new();
    for path in existing {
        let normalized = ide_build::gradle::normalize_linked_projects(root, std::slice::from_ref(&path))
            // A folder deleted since it was linked still keeps its saved entry.
            .unwrap_or_else(|_| vec![path]);
        for path in normalized {
            if !linked.contains(&path) {
                linked.push(path);
            }
        }
    }
    if link {
        let directories: Vec<String> = paths
            .iter()
            .map(|path| {
                let path = root.join(path);
                let is_script = path.file_name().and_then(|n| n.to_str()).is_some_and(|name| {
                    ide_build::gradle::SETTINGS_FILES.contains(&name) || ide_build::gradle::BUILD_FILES.contains(&name)
                });
                if is_script && path.is_file() {
                    path.parent().unwrap_or(root).to_string_lossy().into_owned()
                } else {
                    path.to_string_lossy().into_owned()
                }
            })
            .collect();
        for path in ide_build::gradle::normalize_linked_projects(root, &directories)? {
            if !linked.contains(&path) {
                linked.push(path);
            }
        }
    } else {
        let unlinked: Vec<String> = paths.iter().map(|p| ide_build::gradle::linked_project_key(root, p)).collect();
        linked.retain(|path| !paths.contains(path) && !unlinked.contains(path));
    }
    Ok(linked)
}

async fn set_gradle_projects(host: &Host, window: &str, paths: Vec<String>, link: bool) -> IdeResult<BuildModel> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let p = project.clone();
    let (model, android_changed) = blocking(move || {
        let project = p;
        if ide_workspace::workspace::Workspace::load(&project.root)?.is_some() {
            return Err(IdeError::invalid("Open a workspace member as a project to link Gradle builds"));
        }
        let linked = linked_gradle_paths(&project.root, &project.settings.effective(), &paths, link)?;
        let key = "languages.java.gradle.linkedProjects";
        let settings =
            project.settings.set(ide_workspace::settings::SettingsScope::Project, key, serde_json::json!(linked))?;
        let android_changed = crate::android_env::apply(&project);
        project.refresh_index_scope();
        project.lsp.reconfigure_soon();
        project.sink.emit(IdeEvent::SettingsChanged { key: key.into() });
        project.sink.emit(IdeEvent::ProjectRootsChanged { root: project.root.clone().into() });
        Ok::<_, IdeError>((
            load(&workspace::Scope::alone(project.root.clone(), project.build_cache_dir(), settings)),
            android_changed,
        ))
    })
    .await?;
    if android_changed {
        crate::android_env::restart_servers(&project).await;
    }
    Ok(model)
}

#[command(trust = trusted)]
pub async fn gradle_link_projects(host: &Host, window: &str, paths: Vec<String>) -> IdeResult<BuildModel> {
    // Links independent builds without changing their Gradle scripts.
    set_gradle_projects(host, window, paths, true).await
}

#[command(trust = trusted)]
pub async fn gradle_unlink_projects(host: &Host, window: &str, paths: Vec<String>) -> IdeResult<BuildModel> {
    // Stops importing the selected independent builds; files and saved run configurations stay intact.
    set_gradle_projects(host, window, paths, false).await
}

fn linked_sbt_paths(
    root: &Path,
    settings: &ide_core::settings::SbtSettings,
    paths: &[String],
    link: bool,
) -> IdeResult<Vec<String>> {
    let existing = settings
        .linked_projects
        .clone()
        .unwrap_or_else(|| ide_build::sbt::load_linked(root, settings).into_iter().map(|b| b.dir).collect());
    let mut linked = Vec::new();
    for path in existing {
        // A folder deleted since it was linked still keeps its saved entry.
        let normalized =
            ide_build::sbt::normalize_linked_projects(root, std::slice::from_ref(&path)).unwrap_or_else(|_| vec![path]);
        for path in normalized {
            if !linked.contains(&path) {
                linked.push(path);
            }
        }
    }
    if link {
        let directories: Vec<String> = paths
            .iter()
            .map(|path| {
                let path = root.join(path);
                let is_build_file = path.file_name().and_then(|n| n.to_str()) == Some("build.sbt");
                if is_build_file && path.is_file() {
                    path.parent().unwrap_or(root).to_string_lossy().into_owned()
                } else {
                    path.to_string_lossy().into_owned()
                }
            })
            .collect();
        for path in ide_build::sbt::normalize_linked_projects(root, &directories)? {
            if !linked.contains(&path) {
                linked.push(path);
            }
        }
    } else {
        let unlinked: Vec<String> = paths.iter().map(|p| ide_build::sbt::linked_project_key(root, p)).collect();
        linked.retain(|path| !paths.contains(path) && !unlinked.contains(path));
    }
    Ok(linked)
}

/// One lock per project root, so overlapping `set_sbt_projects` calls each start from
/// the link list the previous call saved.
static SBT_LINK_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();

fn sbt_link_lock(root: &Path) -> Arc<Mutex<()>> {
    SBT_LINK_LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(root.to_path_buf())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

async fn set_sbt_projects(host: &Host, window: &str, paths: Vec<String>, link: bool) -> IdeResult<BuildModel> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    blocking(move || {
        if ide_workspace::workspace::Workspace::load(&project.root)?.is_some() {
            return Err(IdeError::invalid("Open a workspace member as a project to link sbt builds"));
        }
        // Read, compute and write of the saved links are one unit per project: overlapping
        // link/unlink requests must not each start from the list the previous one replaced.
        let link_lock = sbt_link_lock(&project.root);
        let _links = link_lock.lock().unwrap_or_else(|e| e.into_inner());
        // Another window may have saved links since this window's cache was read: start from
        // the files, not the stale cache.
        project.settings.reload();
        let linked = linked_sbt_paths(&project.root, &project.settings.effective().languages.sbt, &paths, link)?;
        let key = "languages.sbt.linkedProjects";
        let settings =
            project.settings.set(ide_workspace::settings::SettingsScope::Project, key, serde_json::json!(linked))?;
        project.refresh_index_scope();
        project.lsp.reconfigure_soon();
        project.sink.emit(IdeEvent::SettingsChanged { key: key.into() });
        project.sink.emit(IdeEvent::ProjectRootsChanged { root: project.root.clone().into() });
        Ok::<BuildModel, IdeError>(load(&workspace::Scope::alone(
            project.root.clone(),
            project.build_cache_dir(),
            settings,
        )))
    })
    .await
}

#[command(trust = trusted)]
pub async fn sbt_link_projects(host: &Host, window: &str, paths: Vec<String>) -> IdeResult<BuildModel> {
    // Links independent builds without changing their sbt files.
    set_sbt_projects(host, window, paths, true).await
}

#[command(trust = trusted)]
pub async fn sbt_unlink_projects(host: &Host, window: &str, paths: Vec<String>) -> IdeResult<BuildModel> {
    // Stops importing the selected independent builds; files and saved run configurations stay intact.
    set_sbt_projects(host, window, paths, false).await
}

struct MavenSourceRefresh {
    root: PathBuf,
    repository: PathBuf,
    candidates: Vec<(usize, sources::Artifact)>,
}

fn cached_maven_sources(
    model: &BuildModel,
    scopes: Vec<workspace::Scope>,
    window_root: &Path,
    build_dir: Option<&str>,
) -> Vec<MavenSourceRefresh> {
    let Some(maven) = &model.maven else { return Vec::new() };
    scopes
        .into_iter()
        .filter(|scope| workspace::selected(scope, window_root, BuildTool::Maven, build_dir))
        .filter_map(|scope| {
            let repository = ide_sdk::apply::maven_local_repository(&scope.root, &scope.settings)
                .or_else(ide_build::maven::default_local_repo)?;
            let projects = maven.projects.iter().enumerate().filter(|(_, project)| {
                Path::new(project.project_root.as_deref().unwrap_or_default()) == scope.root
                    || (project.project_root.is_none() && scope.root == window_root)
            });
            let candidates = sources::cached_snapshots(&repository, projects);
            (!candidates.is_empty()).then_some(MavenSourceRefresh { root: scope.root, repository, candidates })
        })
        .collect()
}

/// Runs Maven (`help:effective-pom dependency:tree`) or Gradle (`tasks --all`) in the
/// background, reporting progress on `on_progress`; cancellable with `cancel_request(request)`.
/// Returns the refreshed model, none with `skip_model` (a reload of several members wants only
/// the last one's); a failed build is reported in its `syncError`. With `changed_only` (an
/// automatic reload) a top-level Maven project with the inputs of a recent sync keeps its results.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn build_sync(
    host: &Host,
    window: &str,
    tool: BuildTool,
    request: RequestId,
    offline: bool,
    profiles: Vec<String>,
    build_dir: Option<String>,
    on_progress: Channel<SyncProgress>,
    // Clients before them send none.
    #[default] skip_model: bool,
    #[default] changed_only: bool,
) -> IdeResult<Option<BuildModel>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let token = host.begin_project_request(window, request);
    let completion_token = token.clone();
    let bridge_profiles = profiles.clone();
    let p = project.clone();
    let config = host.config_dir.clone();
    let runtime = host.runtime.clone();
    let result = blocking(move || {
        let output = SyncOutput::new(on_progress, runtime.clone());
        // AGP needs the SDK to configure the build: one that changed since the project opened
        // (a build just linked, a new `local.properties`) counts for this sync already.
        // The language servers follow at once, however the sync ends.
        if tool == BuildTool::Gradle && crate::android_env::apply_before_sync(&p) {
            // So does the settings page, which shows the SDK in use.
            p.sink.emit(IdeEvent::AndroidSdkChanged { root: p.root.clone().into() });
            let p = p.clone();
            runtime.spawn(async move { crate::android_env::restart_servers(&p).await });
        }
        let selected = workspace::selected_scopes(&p, &config, tool, build_dir.as_deref())?;
        if selected.is_empty() {
            return Err(IdeError::not_found("Build project is no longer linked"));
        }
        let roots: Vec<PathBuf> = selected.iter().map(|scope| scope.root.clone()).collect();
        for scope in selected {
            if token.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let (root, cache, settings) = (&scope.root, &scope.cache, &scope.settings);
            let current = load(&scope);
            if tool == BuildTool::Maven && current.maven.is_some() {
                let changed = ide_build::save_maven_profiles(cache, &profiles).unwrap_or_else(|e| {
                    tracing::warn!("Maven profiles not saved: {e}");
                    false
                });
                if changed {
                    p.sink.emit(IdeEvent::ProjectRootsChanged { root: p.root.clone().into() });
                }
                if let Err(e) = ide_build::save_maven_offline(cache, offline) {
                    tracing::warn!("Maven offline mode not saved: {e}");
                }
            }
            let options = SyncOptions { changed_only, ..sync_options(&scope, &current, offline, &profiles) };
            let progress = |p: SyncProgress| output.send(p);
            match tool {
                BuildTool::Maven if current.maven.is_some() => ide_build::sync_maven_skipping(
                    root,
                    cache,
                    &options,
                    &token,
                    &progress,
                    skip_build_dir(root, settings),
                )?,
                BuildTool::Maven => {}
                BuildTool::Gradle => {
                    for g in current
                        .gradle
                        .iter()
                        .filter(|g| build_dir.as_ref().is_none_or(|dir| p.root.join(dir) == root.join(&g.dir)))
                    {
                        if token.is_cancelled() {
                            return Err(IdeError::cancelled());
                        }
                        let options = SyncOptions {
                            env: g.env.clone(),
                            gradle_command: Some(g.command.clone()),
                            ..options.clone()
                        };
                        // The build as the published model names it, so the Sync tab can find its node.
                        let build = if *root == p.root { g.dir.clone() } else { workspace::absolute(root, &g.dir) };
                        let progress = |mut p: SyncProgress| {
                            p.build = Some(build.clone());
                            progress(p);
                        };
                        ide_build::sync_gradle_model(root, cache, g, &options, &token, &progress)?;
                    }
                }
            }
        }
        // The last build may have used other dependencies (another branch's): what it reported on
        // unchanged files can no longer hold.
        p.reported_files.clear_under(&roots, compile::DIAGNOSTICS_SOURCE, &p.sink);
        let load = p.maven_dirs.write().begin();
        let scopes = workspace::scopes(&p, &config)?;
        let model = published_model(&p.root, &scopes, tool, build_dir.as_deref(), offline, skip_model);
        apply_maven_model(&p, load, &model);
        let updates = workspace::update_files(&p.root, &scopes, &model, tool, None);
        let reimports = reimport_files(&p.root, &scopes, &model, tool, build_dir.as_deref(), offline);
        let snapshots = if tool == BuildTool::Maven && !offline {
            cached_maven_sources(&model, scopes, &p.root, build_dir.as_deref())
        } else {
            Vec::new()
        };
        Ok::<_, IdeError>((model, updates, reimports, snapshots))
    })
    .await;
    let result = async {
        let (mut model, updates, reimports, snapshots) = result?;
        if completion_token.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        // A reactor or Gradle build may have changed its external project folders.
        project.refresh_index_scope();
        let p = project.clone();
        tokio::task::spawn_blocking(move || p.refresh_repositories());
        project.sink.emit(IdeEvent::ProjectRootsChanged { root: project.root.clone().into() });
        if tool == BuildTool::Gradle {
            let p = project.clone();
            tokio::spawn(async move { crate::android_env::after_gradle_sync(&p).await });
        }
        if tool == BuildTool::Maven
            && model.maven.is_some()
            && let Some(bridge) = &project.kotlin_bridge
        {
            bridge.configure_maven(offline, bridge_profiles.clone());
        }
        if tool == BuildTool::Maven && model.maven.is_some() {
            let p = project.clone();
            let _ = blocking_value(move || refresh_effective_pom_documents(&p)).await;
            // Sources a generator wrote since the language server last heard of them.
            let (lsp, root) = (project.lsp.clone(), project.root.clone());
            tokio::spawn(async move { lsp.notify_generated_sources(&root).await });
        }
        // The Java servers take the profiles, offline mode and local repository of Maven from their
        // configuration, groovy-language-server the libraries' classpath. Unchanged ones keep running.
        let reconfigure =
            tool == BuildTool::Maven || project.lsp.servers().iter().any(|s| s.name == "groovy-language-server");
        let lsp = project.lsp.clone();
        let documents = project.documents.clone();
        if snapshots.is_empty() {
            tokio::spawn(async move {
                update_java_projects(&lsp, &updates, &reimports, reconfigure, None).await;
                refresh_library_archives(&lsp, &documents, &updates, Vec::new()).await;
            });
        } else {
            // JDT LS resolves the binary jars while importing Maven projects.
            update_java_projects(&lsp, &updates, &reimports, reconfigure, Some(&completion_token)).await;
            let cancel = completion_token.clone();
            let (updated, refreshed) = blocking_value(move || {
                let mut refreshed = Vec::new();
                if let Some(maven) = &model.maven {
                    for batch in snapshots {
                        if cancel.is_cancelled() {
                            break;
                        }
                        refreshed.extend(sources::refresh_snapshots(
                            &batch.root,
                            &maven.projects,
                            &batch.repository,
                            &batch.candidates,
                            &bridge_profiles,
                            &cancel,
                        ));
                    }
                }
                (model, refreshed)
            })
            .await?;
            model = updated;
            tokio::spawn(async move {
                refresh_library_archives(&lsp, &documents, &updates, refreshed).await;
            });
        }
        if completion_token.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        Ok((!skip_model).then_some(model))
    }
    .await;
    host.end_request(request);
    result
}

/// Runs the sbt report task of every sbt build of the window's project (the sbt tool
/// window's Reload), reporting progress on `on_progress`; cancellable with
/// `cancel_request(request)`. The evaluated projects and their roots are cached; they
/// overlay the statically detected folders, and Project Structure marks still win.
#[command(trust = trusted)]
pub async fn sbt_sync(
    host: &Host,
    window: &str,
    request: RequestId,
    on_progress: Channel<SyncProgress>,
) -> IdeResult<BuildModel> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let token = host.begin_project_request(window, request);
    let config = host.config_dir.clone();
    let runtime = host.runtime.clone();
    let p = project.clone();
    let result = blocking(move || {
        let output = SyncOutput::new(on_progress, runtime);
        let mut synced = false;
        let mut errors: Vec<String> = Vec::new();
        for scope in workspace::scopes(&p, &config)? {
            if token.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let current = load(&scope);
            for build in &current.sbt {
                let error = ide_build::sync_sbt(
                    &scope.root,
                    &scope.cache,
                    build,
                    &SyncOptions::default(),
                    &token,
                    &|progress| output.send(progress),
                )?;
                errors.extend(error);
                synced = true;
            }
        }
        if !synced {
            return Err(IdeError::not_found("no sbt build in this project"));
        }
        // The other builds' roots are cached; the failed ones are reported to the user.
        if !errors.is_empty() {
            return Err(IdeError::unavailable(errors.join("\n")));
        }
        let scopes = workspace::scopes(&p, &config)?;
        Ok(workspace::load_scopes(&p.root, &scopes))
    })
    .await;
    let model = result;
    // Roots may have changed even when one build failed: refresh either way except on cancel.
    if !matches!(&model, Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled) {
        project.refresh_index_scope();
        project.sink.emit(IdeEvent::ProjectRootsChanged { root: project.root.clone().into() });
    }
    host.end_request(request);
    model
}

/// The reloaded build's files for java-analyzer, none when the reload ran offline: java-analyzer
/// doesn't take the offline setting, and its re-import runs the build tool for what is missing.
fn reimport_files(
    root: &Path,
    scopes: &[workspace::Scope],
    model: &BuildModel,
    tool: BuildTool,
    build_dir: Option<&str>,
    offline: bool,
) -> Vec<PathBuf> {
    if offline { Vec::new() } else { workspace::update_files(root, scopes, model, tool, build_dir) }
}

/// `reimports` are the build files of the reloaded build alone.
async fn update_java_projects(
    lsp: &ide_lsp::LspManager,
    updates: &[PathBuf],
    reimports: &[PathBuf],
    reconfigure: bool,
    wait: Option<&CancellationToken>,
) {
    if reconfigure {
        lsp.reconfigure().await;
    }
    // java-analyzer re-imports everything it serves when one of its build files changes, so only
    // the servers of the reloaded build hear of it.
    lsp.java_analyzer_reimport(reimports);
    // JDT LS caches its classpath and re-imports on build-file changes. Ask it to
    // re-resolve dependencies even when the build files stayed the same (#436).
    if let Err(e) = lsp.java_update_project_configs(updates, wait).await {
        tracing::debug!("Updating Java project configurations: {e}");
    }
}

/// Re-read open library classes whose binary or attached sources changed in place.
async fn refresh_library_archives(
    lsp: &Arc<ide_lsp::LspManager>,
    documents: &Arc<ide_workspace::Documents>,
    updates: &[PathBuf],
    refreshed: Vec<PathBuf>,
) {
    let changed = {
        let lsp = lsp.clone();
        tokio::task::spawn_blocking(move || lsp.changed_library_archives()).await.unwrap_or_default()
    };
    let archives: HashSet<_> = changed.into_iter().chain(refreshed).collect();
    if let Err(e) = lsp.java_refresh_archives(updates, &archives).await {
        tracing::debug!("openidea.java.refreshArchives: {e}");
    }
    lsp.invalidate_library_archives(&archives);
    refresh_changed_classes(lsp, documents, archives).await;
}

/// Shows open decompiled classes again whose class file or archive changed since it was read, or
/// whose archive is one of `archives`.
pub(super) async fn refresh_changed_classes(
    lsp: &Arc<ide_lsp::LspManager>,
    documents: &Arc<ide_workspace::Documents>,
    archives: HashSet<PathBuf>,
) {
    let changed = {
        let (lsp, documents) = (lsp.clone(), documents.clone());
        tokio::task::spawn_blocking(move || {
            documents
                .open_documents()
                .into_iter()
                .filter_map(|doc| Some((doc, documents.virtual_uri(doc).ok().flatten()?)))
                .filter(|(_, uri)| {
                    lsp.library_class_changed(uri)
                        || ide_lsp::LspManager::library_archive(uri).is_some_and(|archive| archives.contains(&archive))
                })
                .collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default()
    };
    for (doc, uri) in changed {
        match lsp.refresh_virtual(doc, &uri).await {
            Ok(content) => {
                let vd = content.document;
                if let Err(e) =
                    documents.replace_virtual_from(doc, &vd.text, &vd.encoding, vd.has_bom, content.provider)
                {
                    tracing::debug!("refreshing {uri}: {e}");
                }
            }
            Err(e) => tracing::debug!("refreshing {uri}: {e}"),
        }
    }
}

/// The POM of the Maven module `pom` (project-relative) and its parents in the project, nearest
/// first, with their texts.
pub(super) fn pom_and_parents(
    project: &Project,
    config: &Path,
    pom: &str,
) -> IdeResult<Vec<(std::path::PathBuf, String)>> {
    let scopes = workspace::scopes(project, config)?;
    let path = project.root.join(pom);
    let scope = scopes
        .iter()
        .filter(|s| path.starts_with(&s.root))
        .max_by_key(|s| s.root.components().count())
        .ok_or_else(|| IdeError::not_found("Maven project is no longer linked"))?;
    let model = load(scope).maven.unwrap_or_default();
    let pom = model
        .projects
        .iter()
        .find(|p| scope.root.join(&p.pom) == path)
        .ok_or_else(|| IdeError::not_found("Maven project is no longer linked"))?;
    ide_build::pom_edit::declaring_poms(&model, &pom.pom)
        .into_iter()
        .map(|rel| {
            let path = scope.root.join(rel);
            let text = project.text_of(&path)?;
            Ok((path, text))
        })
        .collect()
}

/// The POM declaring `dependency` for the Maven module `pom` (project-relative): the
/// module's own, else its nearest parent in the project; its path, text and declaration.
fn declaring_pom(
    project: &Project,
    config: &Path,
    pom: &str,
    dependency: &ArtifactKey,
) -> IdeResult<(std::path::PathBuf, String, Range)> {
    for (path, text) in pom_and_parents(project, config, pom)? {
        if let Some(range) = ide_build::pom_edit::declaration(&text, dependency) {
            return Ok((path, text, range));
        }
    }
    Err(IdeError::not_found(format!(
        "{dependency} is not declared in a pom.xml of this project (it may come from an imported BOM or an external parent POM)"
    )))
}

/// The `.toml` of a version catalog the build in `build_dir` imports as `group:artifact:version`,
/// once a build has downloaded it.
#[command(trust = trusted)]
pub async fn gradle_published_catalog(
    host: &Host,
    window: &str,
    coordinates: String,
    // Clients before it send none: the window's settings.
    #[default] build_dir: ide_core::IpcPath,
) -> IdeResult<Option<ide_core::IpcPath>> {
    let project = host.project(window)?;
    blocking_value(move || {
        let scope = workspace::pom_scope(&project, &build_dir);
        ide_sdk::libraries::published_version_catalog(&scope.root, &scope.settings, &coordinates).map(Into::into)
    })
    .await
}

/// The resolved dependency tree of a Gradle project for one configuration (Dependency Analyzer).
#[command(trust = trusted)]
pub async fn gradle_dependencies(
    host: &Host,
    window: &str,
    gradle_path: String,
    configuration: String,
    offline: bool,
    request: RequestId,
    build_dir: Option<String>,
) -> IdeResult<Vec<ide_build::GradleDependency>> {
    // `gradle_path` is `:`, `:app`…; the tree comes from Gradle's `dependencies` report.
    host.require_trust(window)?;
    let project = host.project(window)?;
    let config = host.config_dir.clone();
    let token = host.begin_project_request(window, request);
    let result = blocking(move || {
        let scopes = workspace::scopes(&project, &config)?;
        let scope = scopes
            .iter()
            .find(|s| workspace::selected(s, &project.root, BuildTool::Gradle, build_dir.as_deref()))
            .ok_or_else(|| IdeError::not_found("Gradle project is no longer linked"))?;
        let model = load(scope);
        let gradle = model
            .gradle
            .iter()
            .find(|g| build_dir.as_ref().is_none_or(|dir| project.root.join(dir) == scope.root.join(&g.dir)))
            .ok_or_else(|| IdeError::not_found("Gradle project is no longer linked"))?;
        let options = SyncOptions {
            offline,
            env: gradle.env.clone(),
            gradle_command: Some(gradle.command.clone()),
            ..Default::default()
        };
        let dependencies =
            ide_build::gradle_dependencies(&scope.root, gradle, &options, &gradle_path, &configuration, &token)?;
        // What plugins read of the build (`build.dependencies`) instead of running Gradle.
        let report = ide_build::GradleReport { project: gradle_path, configuration, dependencies };
        let cache = ide_build::gradle::cache_dir(&scope.cache, &gradle.dir);
        if let Err(e) = ide_build::save_gradle_report(&scope.root, &cache, gradle, &report) {
            tracing::debug!("keeping the dependencies report of {}: {e}", report.project);
        } else {
            project.libraries_flight.invalidate();
        }
        Ok(report.dependencies)
    })
    .await;
    host.end_request(request);
    result
}

/// What the Dependency Analyzer has of the builds of `project` at `root` (the project, or one
/// of its workspace members), without running a build tool: the Maven modules as last synced
/// and the Gradle reports read since the build files last changed.
pub(crate) fn analyzed_dependencies(
    project: &Project,
    config: &Path,
    root: &Path,
) -> IdeResult<crate::plugins::BuildGraph> {
    let mut graph = crate::plugins::BuildGraph::default();
    for scope in workspace::scopes(project, config)?.iter().filter(|s| root == project.root || s.root == root) {
        let model = load_synced(scope);
        graph.maven.extend(model.maven.into_iter().flat_map(|m| m.projects));
        for build in &model.gradle {
            let reports =
                ide_build::gradle_reports(&scope.root, &ide_build::gradle::cache_dir(&scope.cache, &build.dir), build);
            // buildSrc can't be analyzed from the build, as in the Dependency Analyzer.
            for p in build.projects.iter().filter(|p| !p.build.as_deref().is_some_and(|b| b.ends_with(":buildSrc"))) {
                graph.gradle.push(crate::plugins::GradleModule {
                    path: p.path.clone(),
                    reports: reports.iter().filter(|r| r.project == p.path).cloned().collect(),
                });
            }
        }
    }
    Ok(graph)
}

/// Maven models and resolved local repository paths for `project` at `root`.
pub(crate) fn maven_models(
    project: &Project,
    config: &Path,
    root: &Path,
) -> IdeResult<Vec<(PathBuf, ide_build::MavenModel, Option<PathBuf>)>> {
    let mut out = Vec::new();
    for scope in workspace::scopes(project, config)?.iter().filter(|s| root == project.root || s.root == root) {
        let model = load_synced(scope);
        let repo = ide_sdk::apply::maven_local_repository(&scope.root, &scope.settings)
            .or_else(ide_build::maven::default_local_repo);
        if let Some(maven) = model.maven {
            out.push((scope.root.clone(), maven, repo));
        }
    }
    Ok(out)
}

/// Where the direct dependency `dependency` of the Maven module `pom` is declared.
#[command(trust = trusted)]
pub async fn maven_dependency_declaration(
    host: &Host,
    window: &str,
    pom: String,
    dependency: ArtifactKey,
) -> IdeResult<Location> {
    let project = host.project(window)?;
    let config = host.config_dir.clone();
    blocking(move || {
        let (path, _, range) = declaring_pom(&project, &config, &pom, &dependency)?;
        Ok(Location::file(path, range))
    })
    .await
}

/// The go-to-declaration target at `pos` of a Maven POM: the definition of the
/// `${property}` at the caret, the parent POM, or the dependency / plugin's own POM
/// (a project module first, then the local repository). A dependency without a
/// resolvable artifact POM falls back to its management entry.
#[command(trust = trusted)]
pub async fn maven_goto_declaration(host: &Host, window: &str, pom: String, pos: Pos) -> IdeResult<Option<PomGoto>> {
    // `pom` is project-relative, or absolute for a parent POM opened from the local repository.
    // The parent chain reaches into the local repository when a parent is not in the project;
    // without a managed version the target is the artifact's own POM (a project module's, or the
    // local repository's). `None` when nothing resolvable is under the caret.
    let project = host.project(window)?;
    blocking(move || {
        let given = Path::new(&pom);
        let path = if given.is_absolute() { given.to_path_buf() } else { project.root.join(given) };
        let text = project.text_of(&path)?;
        let scope = workspace::pom_scope(&project, &path);
        let options = pom_navigation_options(&scope, &workspace::maven_dir(&project, &scope, &path));
        let modules = || maven_modules(&project, &scope);
        Ok(ide_build::maven::goto_declaration_with(&text, &path, pos, options, modules))
    })
    .await
}

/// Usages of the Maven property at `pos` (a `${property}` reference or a `<properties>` entry):
/// every declaration and reference in the project's POMs and the parent chain.
#[command(trust = trusted)]
pub async fn maven_property_usages(
    host: &Host,
    window: &str,
    pom: String,
    pos: Pos,
    request: RequestId,
) -> IdeResult<Option<Vec<Location>>> {
    let project = host.project(window)?;
    let cancel = host.begin_project_read_request(window, request);
    let result = blocking(move || {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let given = Path::new(&pom);
        let path = if given.is_absolute() { given.to_path_buf() } else { project.root.join(given) };
        let text = project.text_of(&path)?;
        let Some(name) = ide_build::maven::property_name_at(&text, pos) else {
            return Ok(None);
        };
        let scope = workspace::pom_scope(&project, &path);
        let options = pom_navigation_options(&scope, &workspace::maven_dir(&project, &scope, &path));
        let model = load(&scope);
        let mut files = ide_build::maven::build_files(&project.root, &model.maven.unwrap_or_default());
        files.extend(ide_build::maven::parent_pom_files(&path, &text, options.local_repo.clone()));
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for file in files {
            let canonical = ide_core::canonicalize(&file).unwrap_or(file.clone());
            if !seen.insert(canonical.clone()) {
                continue;
            }
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let Some(content) = project.text_of(&file).ok().or_else(|| std::fs::read_to_string(&file).ok()) else {
                continue;
            };
            for range in ide_build::maven::property_usages_in(&content, &name) {
                out.push(Location::file(canonical.clone(), range));
            }
        }
        Ok(Some(out))
    })
    .await;
    host.end_request(request);
    result
}

/// Gutter targets of the unversioned dependencies and plugins in a Maven POM:
/// the management declarations that actually supply their versions, including
/// parent POMs and imported BOMs. Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn maven_managed_declarations(
    host: &Host,
    window: &str,
    pom: String,
    request: RequestId,
) -> IdeResult<Vec<PomManagedDeclaration>> {
    let project = host.project(window)?;
    let cancel = host.begin_project_read_request(window, request);
    let result = blocking(move || {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let given = Path::new(&pom);
        let path = if given.is_absolute() { given.to_path_buf() } else { project.root.join(given) };
        let text = project.text_of(&path)?;
        let scope = workspace::pom_scope(&project, &path);
        let options = pom_navigation_options(&scope, &workspace::maven_dir(&project, &scope, &path));
        let cancelled = cancel.clone();
        let modules = || {
            if cancelled.is_cancelled() {
                return Vec::new();
            }
            maven_modules(&project, &scope)
        };
        let declarations = ide_build::maven::managed_declarations_with(&text, &path, options, modules);
        if cancel.is_cancelled() { Err(IdeError::cancelled()) } else { Ok(declarations) }
    })
    .await;
    host.end_request(request);
    result
}

/// Duplicate `<dependency>` declarations in a Maven POM, scoped per `<dependencies>` block and
/// resolved with inherited parent properties and active profiles. Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn maven_duplicate_dependencies(
    host: &Host,
    window: &str,
    pom: String,
    request: RequestId,
) -> IdeResult<Vec<PomDuplicateDependency>> {
    let project = host.project(window)?;
    let cancel = host.begin_project_read_request(window, request);
    let result = blocking(move || {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let given = Path::new(&pom);
        let path = if given.is_absolute() { given.to_path_buf() } else { project.root.join(given) };
        let text = project.text_of(&path)?;
        let scope = workspace::pom_scope(&project, &path);
        let options = pom_navigation_options(&scope, &workspace::maven_dir(&project, &scope, &path));
        let duplicates = ide_build::maven::duplicate_dependencies_with(&text, &path, options);
        if cancel.is_cancelled() { Err(IdeError::cancelled()) } else { Ok(duplicates) }
    })
    .await;
    host.end_request(request);
    result
}

/// Undefined `${property}` references in a Maven POM, resolved through the parent chain,
/// active profiles, `.mvn/maven.config` and Maven's built-ins. Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn maven_undefined_properties(
    host: &Host,
    window: &str,
    pom: String,
    request: RequestId,
) -> IdeResult<Vec<ide_build::maven::PomUndefinedProperty>> {
    let project = host.project(window)?;
    let cancel = host.begin_project_read_request(window, request);
    let result = blocking(move || {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let given = Path::new(&pom);
        let path = if given.is_absolute() { given.to_path_buf() } else { project.root.join(given) };
        let text = project.text_of(&path)?;
        let scope = workspace::pom_scope(&project, &path);
        let options = pom_navigation_options(&scope, &workspace::maven_dir(&project, &scope, &path));
        let undefined = ide_build::maven::undefined_properties_with(&text, &path, options);
        if cancel.is_cancelled() { Err(IdeError::cancelled()) } else { Ok(undefined) }
    })
    .await;
    host.end_request(request);
    result
}

/// Built-in Maven POM model inspections: required coordinates and versions, invalid scope or
/// packaging, duplicate definitions and unknown elements. Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn maven_pom_model_problems(
    host: &Host,
    window: &str,
    pom: String,
    request: RequestId,
) -> IdeResult<Vec<ide_build::maven::PomModelProblem>> {
    let project = host.project(window)?;
    let cancel = host.begin_project_read_request(window, request);
    let result = blocking(move || {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let given = Path::new(&pom);
        let path = if given.is_absolute() { given.to_path_buf() } else { project.root.join(given) };
        let text = project.text_of(&path)?;
        let scope = workspace::pom_scope(&project, &path);
        let options = pom_navigation_options(&scope, &workspace::maven_dir(&project, &scope, &path));
        let problems = ide_build::maven::pom_model_problems_with(&text, &path, options);
        if cancel.is_cancelled() { Err(IdeError::cancelled()) } else { Ok(problems) }
    })
    .await;
    host.end_request(request);
    result
}

/// Decodes the POM path carried by an `effective-pom:<hex of its JSON>/effective-pom.xml` URI.
pub(super) fn effective_pom_uri_pom(uri: &str) -> Option<String> {
    let hex = uri.strip_prefix("effective-pom:")?.split('/').next()?;
    if hex.is_empty() || hex.len() % 2 != 0 {
        return None;
    }
    let bytes: Vec<u8> =
        (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(hex.get(i..i + 2)?, 16).ok()).collect::<Option<_>>()?;
    let json: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    json.get("pom")?.as_str().map(str::to_owned)
}

fn contains_pom(
    top: &ide_build::maven::MavenProject,
    target: &str,
    projects: &[ide_build::maven::MavenProject],
    depth: usize,
) -> bool {
    if depth > 32 {
        return false;
    }
    top.pom == target
        || top.modules.iter().any(|module| {
            module == target
                || projects
                    .iter()
                    .find(|p| p.pom == *module)
                    .is_some_and(|p| contains_pom(p, target, projects, depth + 1))
        })
}

/// One Maven project's effective POM read from the last sync's cached `help:effective-pom` output.
struct EffectivePom {
    text: String,
    display_name: String,
    pom: String,
}

/// Reads the effective POM of one Maven project from the cache. Runs on the blocking pool; no Maven
/// invocation.
fn effective_pom_text(project: &Project, uri: &str) -> IdeResult<EffectivePom> {
    let pom = effective_pom_uri_pom(uri).ok_or_else(|| IdeError::invalid("invalid effective-pom URI"))?;
    let requested = if Path::new(&pom).is_absolute() { PathBuf::from(&pom) } else { project.root.join(&pom) };
    let requested = ide_core::canonicalize(&requested).unwrap_or(requested);
    let scope = workspace::scope_for(project, &requested)?;
    let maven = load(&scope).maven.ok_or_else(|| IdeError::not_found("no Maven project"))?;
    let target = maven
        .projects
        .iter()
        .find(|p| {
            ide_core::canonicalize(scope.root.join(&p.pom)).unwrap_or_else(|_| scope.root.join(&p.pom)) == requested
        })
        .ok_or_else(|| IdeError::not_found("Maven project not found"))?;
    let tops: Vec<&ide_build::maven::MavenProject> = maven.projects.iter().filter(|p| !p.aggregated).collect();
    let n = tops
        .iter()
        .position(|top| contains_pom(top, &target.pom, &maven.projects, 0))
        .ok_or_else(|| IdeError::not_found("no top-level Maven project"))?;
    let cached = scope.cache.join(format!("effective-pom-{n}.xml"));
    let text = std::fs::read_to_string(&cached)
        .map_err(|_| IdeError::not_found("Effective POM is not available; reload Maven projects first"))?;
    let text = ide_build::maven::effective_pom_project(&text, &target.key())
        .ok_or_else(|| IdeError::not_found("Effective POM is not available for this module"))?;
    Ok(EffectivePom { text, display_name: target.display_name.clone(), pom: target.pom.clone() })
}

/// Open Effective POM buffers (their URI encodes the POM path).
fn effective_pom_open_documents(documents: &ide_workspace::Documents) -> Vec<(DocId, String)> {
    documents
        .open_documents()
        .into_iter()
        .filter_map(|doc| Some((doc, documents.virtual_uri(doc).ok().flatten()?)))
        .filter(|(_, uri)| uri.starts_with("effective-pom:"))
        .collect()
}

/// Re-reads open Effective POM tabs after a Maven sync; their buffer would otherwise keep the
/// resolution from before the reload even though the cached `effective-pom-N.xml` is up to date.
fn refresh_effective_pom_documents(project: &Project) {
    let documents = &project.documents;
    for (doc, uri) in effective_pom_open_documents(documents) {
        match effective_pom_text(project, &uri) {
            Ok(pom) => {
                if let Err(e) = documents.replace_virtual_from(doc, &pom.text, "utf-8", false, None) {
                    tracing::debug!("refreshing {uri}: {e}");
                }
            }
            Err(e) => tracing::debug!("refreshing {uri}: {e}"),
        }
    }
}

/// The read-only effective POM virtual document of one Maven project, read from the last sync's
/// cached `help:effective-pom` output. Runs on the blocking pool; no Maven invocation.
pub(crate) async fn effective_pom_virtual_document(
    host: &Host,
    window: &str,
    uri: &str,
) -> IdeResult<ide_lsp::types::VirtualDocument> {
    let uri = uri.to_owned();
    let project = host.project(window)?;
    blocking(move || {
        let pom = effective_pom_text(&project, &uri)?;
        Ok(ide_lsp::types::VirtualDocument {
            uri: uri.clone(),
            text: pom.text,
            language_id: ide_core::LanguageId::new("xml"),
            title: format!("Effective POM ({})", pom.display_name),
            description: Some(format!("{} › effective-pom", pom.pom)),
            decompiled: false,
            encoding: "utf-8".into(),
            has_bom: false,
            can_reload_encoding: false,
        })
    })
    .await
}

/// The project of the POM at `path`, however its folder is spelled.
fn maven_project_at<'a>(
    projects: &'a [ide_build::MavenProject],
    root: &Path,
    path: &Path,
) -> Option<&'a ide_build::MavenProject> {
    let real = |path: PathBuf| ide_core::canonicalize(&path).unwrap_or(path);
    let wanted = real(path.to_path_buf());
    projects.iter().find(|p| real(root.join(&p.pom)) == wanted)
}

/// Downloads the `sources` or `javadoc` attachment of one Maven dependency into the local
/// repository using the project's Maven launcher and repositories.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn maven_download_artifact(
    host: &Host,
    window: &str,
    pom: String,
    group_id: String,
    artifact_id: String,
    version: String,
    classifier: String,
    request: RequestId,
) -> IdeResult<Option<String>> {
    let project = host.project(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || {
        let settings = project.settings.effective();
        let repository = ide_sdk::apply::maven_local_repository(&project.root, &settings)
            .or_else(ide_build::maven::default_local_repo)
            .ok_or_else(|| IdeError::unavailable("Maven local repository is unavailable"))?;
        let given = Path::new(&pom);
        let path = if given.is_absolute() { given.to_path_buf() } else { project.root.join(given) };
        let scope = workspace::pom_scope(&project, &path);
        let model = load(&scope);
        let maven = model.maven.ok_or_else(|| IdeError::unavailable("no Maven project"))?;
        let owns = |p: &&ide_build::maven::MavenProject| {
            p.dependencies.iter().any(|d| d.group_id == group_id && d.artifact_id == artifact_id)
        };
        let mut owner = maven_project_at(&maven.projects, &project.root, &path)
            .or_else(|| maven.projects.iter().find(owns))
            .or_else(|| maven.projects.first())
            .cloned()
            .ok_or_else(|| IdeError::unavailable("no Maven project"))?;
        let profiles = settings.languages.java.maven.profiles(&ide_build::maven_profiles(&project.build_cache_dir()));
        if !profiles.is_empty() {
            owner.options.push(format!("-P{}", profiles.join(",")));
        }
        let downloaded = ide_build::maven::sources::download_attachment(
            &project.root,
            &owner,
            &group_id,
            &artifact_id,
            &version,
            &classifier,
            &repository,
            &cancel,
        )?;
        Ok(downloaded.map(|p| p.to_string_lossy().into_owned()))
    })
    .await;
    host.end_request(request);
    result
}

/// Generates the Maven Wrapper (`mvnw`, `mvnw.cmd`, `.mvn/wrapper/…`) for the Maven
/// project of `pom` by running the `wrapper:wrapper` goal. An empty `pom` targets the first top-level project.
#[command(trust = trusted)]
pub async fn maven_generate_wrapper(host: &Host, window: &str, pom: String, request: RequestId) -> IdeResult<()> {
    let project = host.project(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || {
        let settings = project.settings.effective();
        let repository = ide_sdk::apply::maven_local_repository(&project.root, &settings)
            .or_else(ide_build::maven::default_local_repo);
        let path = if pom.is_empty() {
            project.root.join("pom.xml")
        } else {
            let given = Path::new(&pom);
            if given.is_absolute() { given.to_path_buf() } else { project.root.join(given) }
        };
        let scope = workspace::pom_scope(&project, &path);
        let model = load(&scope);
        let maven = model.maven.ok_or_else(|| IdeError::unavailable("no Maven project"))?;
        let owner = if pom.is_empty() {
            maven.projects.iter().find(|p| !p.aggregated).or_else(|| maven.projects.first()).cloned()
        } else {
            maven_project_at(&maven.projects, &project.root, &path).cloned()
        }
        .ok_or_else(|| IdeError::not_found("Maven project not found"))?;
        ide_build::maven::wrapper::generate_wrapper(&project.root, &owner, repository.as_deref(), &cancel)
    })
    .await;
    host.end_request(request);
    result
}

fn gradle_modules_cache(root: &Path, settings: &Settings) -> Option<PathBuf> {
    ide_sdk::apply::gradle_user_home(root, settings).map(|home| home.join("caches/modules-2/files-2.1"))
}

fn safe_cache_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

const CACHE_SCAN_BUDGET: usize = 512;
const CACHE_MAX_GROUPS: usize = 8;

fn catalog_dir_names(dir: &Path, prefix: &str, budget: &mut usize, limit: usize) -> Vec<String> {
    if *budget == 0 || limit == 0 {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        if *budget == 0 || out.len() >= limit {
            break;
        }
        *budget -= 1;
        if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else { continue };
        if name.starts_with(prefix) && safe_cache_name(&name) {
            out.push(name);
        }
    }
    out.sort();
    out
}

fn dedupe_options(options: Vec<PomCompletionOption>) -> Vec<PomCompletionOption> {
    let mut out: Vec<PomCompletionOption> =
        Vec::with_capacity(options.len().min(ide_build::maven::completion::MAX_OPTIONS));
    let mut index: HashMap<(String, Option<String>), usize> = HashMap::new();
    for option in options {
        let key = (option.label.clone(), option.group_id.clone());
        if let Some(&i) = index.get(&key) {
            let existing = &mut out[i];
            if existing.version.is_none() && option.version.is_some() {
                existing.version = option.version;
            }
            if existing.detail.is_none() && option.detail.is_some() {
                existing.detail = option.detail;
            }
            existing.managed |= option.managed;
        } else if out.len() < ide_build::maven::completion::MAX_OPTIONS {
            index.insert(key, out.len());
            out.push(option);
        }
    }
    out
}

fn gradle_cache_options(
    root: &Path,
    target: &ide_workspace::dependencies::gradle::CompletionTarget,
) -> Vec<PomCompletionOption> {
    use ide_workspace::dependencies::gradle::CompletionKind;
    let max = ide_build::maven::completion::MAX_OPTIONS;
    let mut out = Vec::new();
    let mut budget = CACHE_SCAN_BUDGET;
    match target.kind {
        CompletionKind::Group => {
            for group in catalog_dir_names(root, &target.typed, &mut budget, max) {
                out.push(PomCompletionOption::simple(group, None));
            }
        }
        CompletionKind::Name => {
            if let Some(group) = &target.group
                && safe_cache_name(group)
            {
                for artifact in catalog_dir_names(&root.join(group), &target.typed, &mut budget, max) {
                    out.push(PomCompletionOption::simple(artifact, Some(group.clone())));
                }
            }
        }
        CompletionKind::Module => {
            let groups = if let Some((group_prefix, _)) = target.typed.split_once(':') {
                catalog_dir_names(root, group_prefix, &mut budget, CACHE_MAX_GROUPS)
            } else if !target.typed.is_empty() {
                catalog_dir_names(root, &target.typed, &mut budget, CACHE_MAX_GROUPS)
            } else {
                Vec::new()
            };
            let artifact_prefix = target.typed.split_once(':').map_or("", |(_, prefix)| prefix);
            'groups: for group in groups {
                if out.len() >= max || budget == 0 {
                    break;
                }
                let remaining = max - out.len();
                for artifact in catalog_dir_names(&root.join(&group), artifact_prefix, &mut budget, remaining) {
                    out.push(PomCompletionOption::simple(format!("{group}:{artifact}"), None));
                    if out.len() >= max {
                        break 'groups;
                    }
                }
            }
        }
    }
    out.truncate(max);
    out
}

fn local_catalog_options(
    repo: Option<&Path>,
    cache_root: Option<&Path>,
    target: &ide_workspace::dependencies::gradle::CompletionTarget,
) -> Vec<PomCompletionOption> {
    use ide_workspace::dependencies::gradle::CompletionKind;
    let mut out = Vec::new();
    if let Some(cache) = cache_root {
        out.extend(gradle_cache_options(cache, target));
    }
    if let Some(repo) = repo {
        let synthetic = |kind, typed: String, group: Option<String>| PomCompletionTarget {
            from: 0,
            to: 0,
            typed,
            kind,
            group,
            group_unresolved: false,
            artifact: None,
            dep_type: "jar".into(),
            classifier: None,
            qualifier_unresolved: false,
            management_applies: false,
        };
        match target.kind {
            CompletionKind::Group => {
                out.extend(local_options(repo, &synthetic(PomCompletionKind::GroupId, target.typed.clone(), None)))
            }
            CompletionKind::Name => {
                if let Some(group) = &target.group {
                    for option in local_options(
                        repo,
                        &synthetic(PomCompletionKind::ArtifactId, target.typed.clone(), Some(group.clone())),
                    ) {
                        out.push(PomCompletionOption::simple(option.label, option.detail));
                    }
                }
            }
            CompletionKind::Module => {
                if let Some((group, artifact_prefix)) = target.typed.split_once(':') {
                    if !group.is_empty() {
                        for option in local_options(
                            repo,
                            &synthetic(
                                PomCompletionKind::ArtifactId,
                                artifact_prefix.to_owned(),
                                Some(group.to_owned()),
                            ),
                        ) {
                            out.push(PomCompletionOption::simple(format!("{group}:{}", option.label), option.detail));
                        }
                    }
                } else if !target.typed.is_empty() {
                    let groups =
                        local_options(repo, &synthetic(PomCompletionKind::GroupId, target.typed.clone(), None));
                    for group in groups.into_iter().take(8) {
                        for option in local_options(
                            repo,
                            &synthetic(PomCompletionKind::ArtifactId, String::new(), Some(group.label.clone())),
                        ) {
                            out.push(PomCompletionOption::simple(
                                format!("{}:{}", group.label, option.label),
                                option.detail,
                            ));
                        }
                    }
                }
            }
        }
    }
    dedupe_options(out)
}

fn remote_catalog_options(
    cache: &ide_workspace::dependencies::VersionCache,
    target: &ide_workspace::dependencies::gradle::CompletionTarget,
    repositories: &ide_workspace::dependencies::gradle::RepositorySet,
    cancel: &CancellationToken,
) -> Vec<PomCompletionOption> {
    remote_catalog_options_with(target, repositories, cancel, |source, key| cache.versions(source, key, cancel))
}

fn remote_catalog_options_with(
    target: &ide_workspace::dependencies::gradle::CompletionTarget,
    repositories: &ide_workspace::dependencies::gradle::RepositorySet,
    cancel: &CancellationToken,
    mut lookup: impl FnMut(&dyn ide_workspace::dependencies::DependencyVersionSource, &str) -> IdeResult<Vec<String>>,
) -> Vec<PomCompletionOption> {
    use ide_workspace::dependencies::gradle::{CompletionKind, RepositoryKind};
    use ide_workspace::dependencies::maven::decode_artifact_version;
    let mut out = Vec::new();
    let google = RepositoryKind::Google;
    let central = RepositoryKind::MavenCentral;
    let allows_group = |group: &str, source: &RepositoryKind| repositories.catalog_public_group_allowed(group, source);
    let allows_prefix =
        |prefix: &str, source: &RepositoryKind| repositories.catalog_public_prefix_allowed(prefix, source);
    match target.kind {
        CompletionKind::Group => {
            if allows_prefix(&target.typed, &google)
                && let Ok(groups) = lookup(&GoogleMavenGroups, "groups")
            {
                for group in
                    groups.into_iter().filter(|group| group.starts_with(&target.typed) && allows_group(group, &google))
                {
                    if cancel.is_cancelled() {
                        break;
                    }
                    out.push(PomCompletionOption::simple(group, None));
                }
            }
            if !target.typed.is_empty()
                && !cancel.is_cancelled()
                && allows_prefix(&target.typed, &central)
                && let Ok(groups) = lookup(&MavenCentralGroups, &target.typed)
            {
                for group in groups.into_iter().filter(|group| allows_group(group, &central)) {
                    if cancel.is_cancelled() {
                        break;
                    }
                    out.push(PomCompletionOption::simple(group, None));
                }
            }
        }
        CompletionKind::Name => {
            if let Some(group) = &target.group {
                if cancel.is_cancelled() {
                    return dedupe_options(out);
                }
                if allows_group(group, &google)
                    && let Ok(artifacts) = lookup(&GoogleMavenArtifacts { group: group.clone() }, group)
                {
                    for artifact in artifacts.into_iter().filter(|artifact| artifact.starts_with(&target.typed)) {
                        if cancel.is_cancelled() {
                            break;
                        }
                        out.push(PomCompletionOption::simple(artifact, Some(group.clone())));
                    }
                }
                if !cancel.is_cancelled()
                    && allows_group(group, &central)
                    && let Ok(artifacts) = lookup(&MavenCentralArtifacts { group: group.clone() }, &target.typed)
                {
                    for raw in artifacts {
                        if cancel.is_cancelled() {
                            break;
                        }
                        let (artifact, _) = decode_artifact_version(&raw);
                        out.push(PomCompletionOption::simple(artifact.to_owned(), Some(group.clone())));
                    }
                }
            }
        }
        CompletionKind::Module => {
            if let Some((group, artifact_prefix)) = target.typed.split_once(':') {
                if !group.is_empty() {
                    if !cancel.is_cancelled()
                        && allows_group(group, &google)
                        && let Ok(artifacts) = lookup(&GoogleMavenArtifacts { group: group.to_owned() }, group)
                    {
                        for artifact in artifacts.into_iter().filter(|artifact| artifact.starts_with(artifact_prefix)) {
                            if cancel.is_cancelled() {
                                break;
                            }
                            out.push(PomCompletionOption::simple(format!("{group}:{artifact}"), None));
                        }
                    }
                    if !cancel.is_cancelled()
                        && allows_group(group, &central)
                        && let Ok(artifacts) =
                            lookup(&MavenCentralArtifacts { group: group.to_owned() }, artifact_prefix)
                    {
                        for raw in artifacts {
                            if cancel.is_cancelled() {
                                break;
                            }
                            let (artifact, _) = decode_artifact_version(&raw);
                            out.push(PomCompletionOption::simple(format!("{group}:{artifact}"), None));
                        }
                    }
                }
            } else if !target.typed.is_empty() {
                if allows_prefix(&target.typed, &google) && !cancel.is_cancelled() {
                    let groups = lookup(&GoogleMavenGroups, "groups").unwrap_or_default();
                    for group in groups
                        .into_iter()
                        .filter(|group| group.starts_with(&target.typed) && allows_group(group, &google))
                        .take(6)
                    {
                        if cancel.is_cancelled() {
                            break;
                        }
                        if let Ok(artifacts) = lookup(&GoogleMavenArtifacts { group: group.clone() }, &group) {
                            for artifact in artifacts {
                                if cancel.is_cancelled() {
                                    break;
                                }
                                out.push(PomCompletionOption::simple(format!("{group}:{artifact}"), None));
                            }
                        }
                    }
                }
                if !cancel.is_cancelled()
                    && allows_prefix(&target.typed, &central)
                    && let Ok(groups) = lookup(&MavenCentralGroups, &target.typed)
                {
                    for group in groups.into_iter().filter(|group| allows_group(group, &central)).take(6) {
                        if cancel.is_cancelled() {
                            break;
                        }
                        if let Ok(artifacts) = lookup(&MavenCentralArtifacts { group: group.clone() }, "") {
                            for raw in artifacts {
                                if cancel.is_cancelled() {
                                    break;
                                }
                                let (artifact, _) = decode_artifact_version(&raw);
                                out.push(PomCompletionOption::simple(format!("{group}:{artifact}"), None));
                            }
                        }
                    }
                }
            }
        }
    }
    dedupe_options(out)
}

/// How long completion waits for Maven Central before answering from the local repository.
const CENTRAL_WAIT: std::time::Duration = std::time::Duration::from_secs(1);

type PomContextCacheKey = (PathBuf, [u8; 32], Option<PathBuf>, Vec<String>, Option<String>);
type PomContextCacheEntry = (PomContextCacheKey, Instant, Arc<ide_build::maven::PomCompletionContext>);

/// Caches the most recent POM parent/BOM completion context briefly so consecutive keystrokes
/// inside `<dependencies>` don't re-read dozens of BOM POMs from disk.
fn cached_pom_completion_context(
    text: &str,
    path: &Path,
    options: PomNavigationOptions,
) -> Arc<ide_build::maven::PomCompletionContext> {
    static CACHE: Mutex<Option<PomContextCacheEntry>> = Mutex::new(None);
    const TTL: Duration = Duration::from_secs(10);
    let canonical = ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let stamp = ide_build::maven::completion_context_stamp(text);
    let key = (canonical, stamp, options.local_repo.clone(), options.profiles.clone(), options.jdk_version.clone());
    if let Some((cached_key, at, ctx)) = CACHE.lock().unwrap_or_else(|p| p.into_inner()).as_ref()
        && *cached_key == key
        && at.elapsed() < TTL
    {
        return ctx.clone();
    }
    let ctx = Arc::new(ide_build::maven::completion_context(text, path, options));
    *CACHE.lock().unwrap_or_else(|p| p.into_inner()) = Some((key, Instant::now(), ctx.clone()));
    ctx
}

/// Completion of the `<dependency>` coordinate the caret (`offset`, UTF-16) sits
/// in the value of in the POM `doc`, from the local repository and Maven Central.
#[command(trust = trusted)]
pub async fn maven_dependency_completion(
    host: &Host,
    window: &str,
    doc: DocId,
    offset: u32,
    request: RequestId,
) -> IdeResult<Option<PomCompletion>> {
    // The local repository is Settings › Maven's, else `~/.m2/repository` (group ids, the chosen
    // group's artifacts, the chosen artifact's versions), topped up with Maven Central's (the search
    // endpoint's popular coordinates, the published version metadata), which the shared version
    // cache keeps for the session. `None` when the caret is not in a `<dependency>` coordinate element.
    let project = host.project(window)?;
    let cache = host.dependency_versions.clone();
    let central = !host.configured_registries_only();
    let cancel = host.begin_project_read_request(window, request);
    let result = host
        .blocking(move || {
            let snap = project.documents.snapshot(doc)?;
            if snap.large || snap.read_only {
                return Ok(None);
            }
            if snap.path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("toml")) {
                let (dir, settings_text, build_text) = gradle_project_files(&project, &snap.path);
                if !is_declared_gradle_catalog(&settings_text, &snap.path) {
                    return Ok(None);
                }
                let Some(target) = ide_workspace::dependencies::gradle::completion_target(&snap.text, offset) else {
                    return Ok(None);
                };
                let scope = workspace::pom_scope(&project, &dir);
                let repo = ide_sdk::apply::maven_local_repository(&scope.root, &scope.settings)
                    .or_else(ide_build::maven::default_local_repo);
                let gradle_cache = gradle_modules_cache(&scope.root, &scope.settings);
                let mut options = local_catalog_options(repo.as_deref(), gradle_cache.as_deref(), &target);
                let remote = if !central {
                    Vec::new()
                } else {
                    let (cache, target) = (cache.clone(), target.clone());
                    let repositories = ide_workspace::dependencies::gradle::repository_set(&settings_text, &build_text);
                    let worker_cancel = cancel.child_token();
                    let worker_token = worker_cancel.clone();
                    let (tx, rx) = std::sync::mpsc::channel();
                    std::thread::spawn(move || {
                        let _ = tx.send(remote_catalog_options(&cache, &target, &repositories, &worker_token));
                    });
                    let remote = rx.recv_timeout(CENTRAL_WAIT).unwrap_or_default();
                    worker_cancel.cancel();
                    remote
                };
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                options.extend(remote);
                let options = dedupe_options(options);
                let kind = match target.kind {
                    ide_workspace::dependencies::gradle::CompletionKind::Group => PomCompletionKind::GroupId,
                    ide_workspace::dependencies::gradle::CompletionKind::Name
                    | ide_workspace::dependencies::gradle::CompletionKind::Module => PomCompletionKind::ArtifactId,
                };
                return Ok(Some(PomCompletion { from: target.from, to: target.to, kind, options }));
            }
            if !snap.path.file_name().is_some_and(|name| name == "pom.xml") {
                return Ok(None);
            }
            let Some(initial_target) = completion_target(&snap.text, offset) else {
                return Ok(None);
            };
            let scope = workspace::pom_scope(&project, &snap.path);
            let dir = workspace::maven_dir(&project, &scope, &snap.path);
            // Resolve inherited properties + `<dependencyManagement>` (including parent POMs and
            // imported BOMs) only when completing `<artifactId>` (or `<version>` with an unresolved
            // sibling), skipping `pom_navigation_options` disk reads on plain `<groupId>`/`<version>`.
            let needs_context = initial_target.kind == PomCompletionKind::ArtifactId
                || (initial_target.kind == PomCompletionKind::Version
                    && (initial_target.group.is_none() || initial_target.artifact.is_none()));
            let (repo, pom_ctx) = if needs_context {
                let nav_opts = pom_navigation_options(&scope, &dir);
                let repo = nav_opts.local_repo.clone();
                (repo, Some(cached_pom_completion_context(&snap.text, &snap.path, nav_opts)))
            } else {
                let repo = ide_sdk::apply::maven_local_repository_in(&scope.root, &dir, &scope.settings)
                    .or_else(ide_build::maven::default_local_repo);
                (repo, None)
            };
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let target = match &pom_ctx {
                Some(ctx) => completion_target_with_properties(&snap.text, offset, Some(&ctx.properties))
                    .unwrap_or(initial_target),
                None => initial_target,
            };
            let mut options = Vec::new();
            if target.kind == PomCompletionKind::ArtifactId
                && let Some(ctx) = &pom_ctx
            {
                options.extend(managed_options(&ctx.managed, &target));
            }
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if let Some(repo) = repo {
                options.extend(local_options(&repo, &target));
            }
            // Central's answers are cached for the session (the shared version cache).
            // The local repository answers at once: Central gets `CENTRAL_WAIT`, then the
            // lookup finishes in the background and fills the cache for the next request.
            // Offline, behind a proxy or rate-limited, a failed fetch never fails completion.
            // Only the configured package registries: the local repository alone.
            let remote = if !central
                || !super::dependencies::maven_public_lookup_allowed(&project, snap.path.as_ref(), &snap.text)
            {
                Vec::new()
            } else {
                let (cache, target) = (cache.clone(), target.clone());
                let (tx, rx) = std::sync::mpsc::channel();
                std::thread::spawn(move || {
                    let detached = ide_core::CancellationToken::new();
                    let found: Vec<PomCompletionOption> = match target.kind {
                        PomCompletionKind::GroupId if !target.typed.is_empty() => cache
                            .versions(&MavenCentralGroups, &target.typed, &detached)
                            .unwrap_or_default()
                            .into_iter()
                            .map(|label| PomCompletionOption::simple(label, None))
                            .collect(),
                        PomCompletionKind::ArtifactId => match &target.group {
                            Some(group) => cache
                                .versions(&MavenCentralArtifacts { group: group.clone() }, &target.typed, &detached)
                                .unwrap_or_default()
                                .into_iter()
                                .map(|raw| {
                                    let (artifact, version) =
                                        ide_workspace::dependencies::maven::decode_artifact_version(&raw);
                                    let version = version.map(str::to_owned);
                                    PomCompletionOption {
                                        label: artifact.to_owned(),
                                        detail: version.clone(),
                                        group_id: Some(group.clone()),
                                        version,
                                        managed: false,
                                    }
                                })
                                .collect(),
                            None if !target.group_unresolved && !target.typed.is_empty() => cache
                                .versions(&MavenCentralArtifactsByName, &target.typed, &detached)
                                .unwrap_or_default()
                                .into_iter()
                                .filter_map(|raw| ide_workspace::dependencies::maven::decode_artifact_entry(&raw))
                                .map(|item| PomCompletionOption {
                                    label: item.artifact_id,
                                    detail: Some(item.group_id.clone()),
                                    group_id: Some(item.group_id),
                                    version: item.version,
                                    managed: false,
                                })
                                .collect(),
                            None => Vec::new(),
                        },
                        PomCompletionKind::Version => match (&target.group, &target.artifact) {
                            (Some(group), Some(artifact)) => cache
                                .versions(&MavenCentralVersions, &format!("{group}:{artifact}"), &detached)
                                .unwrap_or_default()
                                .into_iter()
                                .map(|label| PomCompletionOption::simple(label, None))
                                .collect(),
                            _ => Vec::new(),
                        },
                        _ => Vec::new(), // A group id from nothing: the search endpoint has no such query.
                    };
                    let _ = tx.send(found);
                });
                rx.recv_timeout(CENTRAL_WAIT).unwrap_or_default()
            };
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            options.extend(remote);
            let mut options = dedupe_options(options);
            if target.kind == PomCompletionKind::ArtifactId
                && target.management_applies
                && !target.qualifier_unresolved
                && let Some(ctx) = &pom_ctx
                && !ctx.managed.is_empty()
            {
                let managed_lookup: HashMap<(&str, &str), (bool, Option<&str>)> = ctx
                    .managed
                    .iter()
                    .filter(|d| d.dep_type == target.dep_type && d.classifier == target.classifier)
                    .map(|d| ((d.group_id.as_str(), d.artifact_id.as_str()), (d.has_version, d.version.as_deref())))
                    .collect();
                for opt in &mut options {
                    if let Some(group) = opt.group_id.as_deref()
                        && let Some(&(has_version, managed_version)) = managed_lookup.get(&(group, opt.label.as_str()))
                    {
                        if has_version {
                            opt.managed = true;
                        }
                        if let Some(v) = managed_version {
                            opt.version = Some(v.to_owned());
                            if target.group.is_some() {
                                opt.detail = Some(v.to_owned());
                            }
                        }
                    }
                }
            }
            Ok(Some(PomCompletion { from: target.from, to: target.to, kind: target.kind, options }))
        })
        .await;
    host.end_request(request);
    result
}

/// Resolve the current POM's Spring Initializr choices only when Edit Starters is invoked.
#[command(trust = trusted)]
pub async fn maven_spring_starters(
    host: &Host,
    window: &str,
    path: PathBuf,
    request: RequestId,
) -> IdeResult<SpringStarters> {
    let project = host.project(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || starters::load(&project, &path, &cancel, ide_scaffold::spring_starters)).await;
    host.end_request(request);
    result
}

/// Update direct dependencies in one undoable edit against the POM the picker displayed.
#[command(trust = trusted)]
pub async fn maven_edit_starters(
    host: &Host,
    window: &str,
    path: PathBuf,
    stamp: String,
    selected: Vec<String>,
) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || starters::apply(&project, &path, &stamp, &selected)).await
}

/// Adds an `<exclusion>` of `exclusion` to the declaration of the direct dependency
/// `dependency` of the Maven module `pom`, through the open document when there is one
/// (saved). Returns the declaration; nothing changes when it already excludes it.
#[command(trust = trusted)]
pub async fn maven_exclude_dependency(
    host: &Host,
    window: &str,
    pom: String,
    dependency: ArtifactKey,
    exclusion: ArtifactKey,
) -> IdeResult<Location> {
    let project = host.project(window)?;
    let config = host.config_dir.clone();
    blocking(move || {
        let (path, text, range) = declaring_pom(&project, &config, &pom, &dependency)?;
        match ide_build::pom_edit::add_exclusion(&text, &dependency, &exclusion) {
            Some(Exclusion::Edit(edits)) => {
                let edit = WorkspaceEdit {
                    files: vec![FileEdit::Edit { path: path.clone().into(), edits, version: None }],
                    ..Default::default()
                };
                project.documents.apply_workspace_edit(&edit)?;
            }
            Some(Exclusion::Present) => {}
            None => return Err(IdeError::not_found(format!("{dependency} is not declared in {}", path.display()))),
        }
        Ok(Location::file(path, range))
    })
    .await
}

/// The Project Structure, roots and JDK a build of a project without a build tool uses.
/// An Eclipse project's `.classpath` libraries and its web content folder count as if they
/// were configured, and a web project with no artifacts gets IDEA's `<name>:war exploded`.
pub(crate) fn structure_inputs(
    root: &Path,
    settings: &Settings,
    detected: &[ide_workspace::roots::SourceFolder],
) -> (ide_core::settings::ProjectStructureSettings, compile::StructureRoots, Option<compile::StructureJdk>) {
    use ide_core::settings::{ArtifactConfig, ArtifactKind, FacetConfig, ProjectLibrary};
    use ide_workspace::roots::{ProjectRoots, RootKind, eclipse};
    let mut ps = settings.project_structure.clone();
    let mut included = Vec::new();
    if let Some(cp) = eclipse::classpath(root).filter(|cp| !cp.libraries.is_empty()) {
        let name = "Eclipse classpath".to_owned();
        if !ps.libraries.iter().any(|l| l.name == name) {
            ps.libraries.push(ProjectLibrary { name: name.clone(), classes: cp.libraries, ..Default::default() });
        }
        included.push(name);
    }
    if !ps.facets.iter().any(|f| f.kind == "web")
        && let Some(web) = eclipse::web_root(root)
    {
        ps.facets.push(FacetConfig {
            kind: "web".into(),
            module: ".".into(),
            descriptor: format!("{web}/WEB-INF/web.xml"),
            descriptor_version: String::new(),
            web_root: web,
        });
        if ps.artifacts.is_empty() {
            let name = root.file_name().map_or_else(|| "app".into(), |n| n.to_string_lossy().into_owned());
            ps.artifacts.push(ArtifactConfig {
                name: format!("{name}:war exploded"),
                kind: ArtifactKind::WarExploded,
                module: ".".into(),
                include_libraries: included,
                ..Default::default()
            });
        }
    }
    let roots = ProjectRoots::compute(detected.to_vec(), &ps);
    let of = |kind: RootKind| roots.roots.iter().filter(|r| r.kind == kind).map(|r| root.join(&r.path)).collect();
    let module = ps.module_settings(root, root);
    let level = module
        .map(|m| m.language_level.as_str())
        .filter(|l| !l.trim().is_empty())
        .unwrap_or(&settings.languages.java.language_level);
    // Without a configured SDK, an installed JDK that can compile the language level.
    let jdk = ide_sdk::apply::module_jdk(root, root, settings)
        .or_else(|| {
            let installed = ide_sdk::java::installed_jdks();
            ide_sdk::java::pick_jdk(&installed, compile::language_release(level)).cloned()
        })
        .map(|j| compile::StructureJdk { home: j.home, major: j.major });
    let (sources, tests): (Vec<PathBuf>, Vec<PathBuf>) = (of(RootKind::Source), of(RootKind::Test));
    let encoding = structure_javac_encoding(root, settings, sources.iter().chain(&tests));
    let roots = compile::StructureRoots {
        sources,
        tests,
        resources: of(RootKind::Resources),
        test_resources: of(RootKind::TestResources),
        excluded: of(RootKind::Excluded),
        encoding: Some(encoding),
        javac_options: ide_run::import::split_args(&settings.build.javac_options),
    };
    (ps, roots, jdk)
}

/// A launch build of a Java project without a build tool: the IDE's Java build compiles its
/// Project Structure, as Build Project does, and the launch runs from the module's outputs.
/// `None` when the project has no Java sources.
#[allow(clippy::too_many_arguments)]
pub(crate) fn structure_launch_build(
    root: &Path,
    settings: &Settings,
    detected: &[ide_workspace::roots::SourceFolder],
    cache: &Path,
    data_dir: &Path,
    service: &ide_build::jbuild::JavaBuildService,
    test: bool,
    kind: BuildKind,
    cancel: &CancellationToken,
    on_event: &(dyn Fn(BuildEvent) + Sync),
) -> Option<IdeResult<compile::LaunchBuild>> {
    let (mut ps, mut roots, jdk) = structure_inputs(root, settings, detected);
    ps.libraries = super::java::unmanaged_libraries(root, &ps);
    super::java::unmanaged_roots(root, &ps, &mut roots);
    let language_level = &settings.languages.java.language_level;
    let incremental = match (jdk.as_ref(), ide_sdk::java::java_build_jar(data_dir)) {
        (Some(jdk), Some(jar)) => compile::structure_build(
            &compile::StructureBuildContext {
                root,
                ps: &ps,
                roots: &roots,
                jdk,
                language_level,
                javac_heap_mb: settings.build.javac_heap_mb,
                javac_vm_options: &ide_run::import::split_args(&settings.build.javac_vm_options),
                cache,
                jar: &jar,
                service,
            },
            kind,
            cancel,
            on_event,
        )
        .inspect_err(|e| tracing::warn!("Incremental Project Structure build failed: {}", e.message))
        .ok()
        .flatten(),
        _ => None,
    };
    if cancel.is_cancelled() {
        return Some(Err(IdeError::cancelled()));
    }
    // Without the incremental build, plain javac.
    let result = match incremental {
        Some(result) => result,
        None => match compile::structure_plan(root, &ps, &roots, jdk.as_ref(), language_level, kind, cache) {
            Ok(Some(plan)) => match compile::run(root, &plan, cancel, on_event) {
                Ok(result) => result,
                Err(e) => return Some(Err(e)),
            },
            Ok(None) => return None,
            Err(e) => return Some(Err(e)),
        },
    };
    let (main, tests) = compile::structure_outputs(root, &ps);
    let mut class_dirs = if test { vec![tests, main] } else { vec![main] };
    class_dirs.retain(|d| d.is_dir());
    // HotSwap scans these outputs for the classes that changed.
    Some(Ok(compile::LaunchBuild {
        class_dirs,
        failure: compile::launch_failure(&result),
        written_classes: Vec::new(),
    }))
}

/// javac's one `-encoding` for the module, as IntelliJ's JPS picks it: the first Settings ›
/// File Encodings mapping (in path order) of a folder holding or inside a source root, or of
/// a `.java` file in one; else the project's encoding.
fn structure_javac_encoding<'a>(
    root: &Path,
    settings: &Settings,
    source_roots: impl Iterator<Item = &'a PathBuf> + Clone,
) -> String {
    let defaults = ide_workspace::file_defaults::FileDefaults::from_settings(settings, Some(root));
    let applies = |path: &Path| {
        let mut roots = source_roots.clone();
        if path.extension().is_some_and(|e| e == "java") {
            roots.any(|r| path.starts_with(r))
        } else {
            path.is_dir() && roots.any(|r| path.starts_with(r) || r.starts_with(path))
        }
    };
    let mapped = defaults.mappings.iter().find(|(path, _)| applies(path)).map(|(_, label)| label.as_str());
    super::java::javac_charset(mapped.unwrap_or(defaults.project_encoding_for(root).label))
}

fn cmake_plan(
    root: &Path,
    kind: BuildKind,
    configs: &[ide_run::RunConfig],
    id: &str,
    settings: &Settings,
    docker_dir: &Path,
) -> IdeResult<compile::BuildPlan> {
    let commands = ide_run::cmake_build_configs(configs, id)?;
    let title = commands.last().map(|c| c.name.clone()).unwrap_or_default();
    let mut steps = Vec::new();
    let mut containers = container::Containers::new(settings, root, docker_dir);
    for mut config in commands {
        let cwd = ide_core::project_roots::resolve(root, config.cwd.as_deref().unwrap_or(Path::new("")));
        let toolchain = cmake_toolchain_of(&config).map(|n| n.unwrap_or_default().to_owned());
        apply_cmake_toolchain(&mut config, settings)?;
        ide_run::prepare_cmake(&config, &cwd)?;
        if kind == BuildKind::Rebuild && config.args.first().is_some_and(|a| a == "--build") {
            config.args.insert(2, "--clean-first".into());
        }
        let mut step = compile::BuildStep::cmake(&config.command, config.args, cwd, config.env);
        // The profile a step belongs to names the toolchain, so a container of its own image.
        if let Some(toolchain) = toolchain {
            containers.step(&mut step, &toolchain)?;
        }
        steps.push(step);
    }
    Ok(compile::BuildPlan { system: compile::BuildSystem::CMake, title, steps })
}

/// Build › Build Project / Rebuild Project / Build Module (`file`: a file or folder of the
/// module) / Build Artifacts, streaming the console and messages on `on_event`; cancellable
/// with `cancel_request(request)`. Diagnostics of `clear` (the files of the previous build)
/// and of earlier builds are cleared first, except in the Maven modules that Build Project leaves
/// out as unchanged; the new messages are published as `build` diagnostics.
/// A build that would change the Unreal Engine stops and returns what it would change, unless
/// `allow_engine_changes`.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn build_run(
    host: &Host,
    window: &str,
    kind: BuildKind,
    file: Option<std::path::PathBuf>,
    cmake: Option<String>,
    allow_engine_changes: bool,
    request: RequestId,
    clear: Vec<std::path::PathBuf>,
    on_event: Channel<BuildEvent>,
) -> IdeResult<BuildResult> {
    run_menu_build(host, window, kind, file, cmake, allow_engine_changes, request, Some(clear), on_event).await
}

/// [`build_run`]; without `clear` the earlier diagnostics stay until the next build that clears them.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_menu_build(
    host: &Host,
    window: &str,
    kind: BuildKind,
    file: Option<std::path::PathBuf>,
    cmake: Option<String>,
    allow_engine_changes: bool,
    request: RequestId,
    clear: Option<Vec<std::path::PathBuf>>,
    on_event: Channel<BuildEvent>,
) -> IdeResult<BuildResult> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let (root, cache, sink) = (project.root.clone(), project.build_cache_dir(), project.sink.clone());
    let file = file.map(|f| ide_core::project_roots::resolve(&root, &f));
    let settings = project.settings.effective();
    let detected = project.detected_roots.read().clone();
    let config_dir = host.config_dir.clone();
    let token = host.begin_project_request(window, request);
    let launch_project = project.clone();
    let (service, data_dir, docker_dir) = (host.java_build.clone(), host.local_data_dir.clone(), host.data_dir.clone());
    let result = blocking(move || {
        let reported = &launch_project.reported_files;
        let clears = clear.is_some();
        reported.merge(clear.unwrap_or_default());
        let clear_except = |unchanged: &HashSet<PathBuf>| {
            if clears { reported.clear_except(unchanged, compile::DIAGNOSTICS_SOURCE, &sink) } else { Vec::new() }
        };
        let clear_all = || {
            clear_except(&HashSet::new());
        };
        let alone = || workspace::Scope::alone(root.clone(), cache.clone(), settings.clone());
        let single = cmake.is_none() && ide_workspace::workspace::Workspace::load(&root)?.is_none();
        if single && launch_project.build_problems.started(GRADLE_PROBLEMS) {
            let builds = ide_build::reported_gradle_builds(&root, &cache, &settings.languages.java.gradle);
            clear_stale_android_problems(&launch_project, &root, &builds, &sink);
        }
        // The IDE's Java build takes the Maven projects of a build it can't do alone, and says itself
        // whether they changed.
        let mut maven_beside = false;
        // A Maven or Gradle project builds with the IDE's Java build (#4078), unless its
        // settings ask for the build tool, or it can't.
        if single {
            let model = with_maven_sync_options(load(&alone()), &cache);
            let served = match file.as_deref() {
                Some(module) => super::java::served_by_service(&root, &model, &settings, module),
                None => super::java::project_served_by_service(&model, &settings),
            };
            maven_beside = file.is_none()
                && !served
                && !settings.languages.java.maven.delegate_build
                && compile::plan(&root, &model, BuildKind::Build, None, None, None, &token).is_ok_and(|plan| {
                    plan.steps.iter().any(|s| matches!(s.java_build(), Some((compile::BuildSystem::Maven, _))))
                });
            if served {
                let service = super::java::ServiceBuild {
                    service: &service,
                    data_dir: &data_dir,
                    root: &root,
                    cache: &cache,
                    settings: &settings,
                    model: &model,
                };
                let target = match file.as_deref() {
                    Some(file) => Target::Module(file),
                    None => Target::Project,
                };
                if let Some(result) =
                    service_build_result(&service, target, kind, &clear_all, reported, &sink, &token, &on_event)?
                {
                    return Ok(result);
                }
            }
        }
        // Fast path (#2476): an unchanged single-project Maven build skips
        // Maven entirely. Previous diagnostics stay: nothing changed, so they
        // are still accurate. They also stay when Maven runs only for the projects outside the
        // root: it says nothing about a file it doesn't compile again.
        let mut unchanged = false;
        if single && !maven_beside && kind == BuildKind::Build {
            let model = with_maven_sync_options(load(&alone()), &cache);
            unchanged = compile::menu_up_to_date(&cache, &root, &model, file.as_deref(), &token);
            if unchanged && !compile::builds_outside(&root, &model, file.as_deref()) {
                let started = std::time::Instant::now();
                let plan = prepare_plan(
                    compile::plan(
                        &root,
                        &model,
                        kind,
                        file.as_deref(),
                        Some(plan_settings(&root, &settings)),
                        None,
                        &token,
                    )?,
                    &root,
                    &settings,
                    &docker_dir,
                )?;
                let _ = on_event.send(BuildEvent::Started { system: plan.system, title: plan.title.clone() });
                let _ = on_event.send(BuildEvent::Output {
                    text: "Up to date: no changes, build skipped.\n".into(),
                    stderr: false,
                });
                return Ok(BuildResult {
                    system: plan.system,
                    title: plan.title,
                    success: true,
                    errors: 0,
                    warnings: 0,
                    duration_ms: started.elapsed().as_secs_f64() * 1000.0,
                    messages: Vec::new(),
                    output_dirs: Vec::new(),
                    engine_changes: None,
                });
            }
        }
        if !single {
            clear_all();
        }
        let mut launch_caches = Vec::new();
        let modified = |file: &Path| std::fs::metadata(file).and_then(|m| m.modified()).ok();
        // The files whose problems stay.
        let mut kept = Vec::new();
        let mut outside = false;
        // The builds that the IDE's Java build takes from the plan.
        let mut beside = None;
        let _ = on_event.send(BuildEvent::Progress { message: "Preparing build…".into(), fraction: None });
        let plan = if let Some(id) = cmake {
            launch_caches.push(cache.clone());
            let configs = super::run::cmake_configs(&root, &settings, &config_dir)?;
            match cmake_plan(&root, kind, &configs, &id, &settings, &docker_dir) {
                Ok(plan) => plan,
                Err(e) if e.kind == ide_core::error::ErrorKind::NotFound => {
                    let configs = super::run::project_configs(&root, &settings, &config_dir)?;
                    cmake_plan(&root, kind, &configs, &id, &settings, &docker_dir)?
                }
                Err(e) => return Err(e),
            }
        } else if let Some(workspace) = ide_workspace::workspace::Workspace::load(&root)? {
            let mut combined: Option<compile::BuildPlan> = None;
            // An attached project's folder stands for that whole project, and for no other.
            let whole = file.as_ref().filter(|f| **f != root && workspace.projects.contains(f));
            let module = file.as_deref().filter(|_| whole.is_none());
            let built = |p: &std::path::PathBuf| match whole {
                Some(whole) => p == whole,
                None => module.is_none_or(|f| f.starts_with(p)),
            };
            let members = workspace_links::menu_members(&launch_project, &workspace.projects, kind, built);
            if let Some(result) = workspace_maven::try_build(
                &workspace.name,
                &members,
                module,
                kind,
                &service,
                &data_dir,
                &docker_dir,
                &launch_project,
                &token,
                &on_event,
            )? {
                return Ok(result);
            }
            for (scope, model) in members {
                let member = &scope.root;
                let workspace::Scope { cache: member_cache, settings, .. } = scope;
                launch_caches.push(member_cache);
                let plan = prepare_plan(
                    compile::plan(member, &model, kind, module, Some(plan_settings(member, &settings)), None, &token)?,
                    member,
                    &settings,
                    &docker_dir,
                )?;
                let plan =
                    with_android(plan, &launch_project, member, &workspace::cache_at(&root, &cache, member), &settings);
                match &mut combined {
                    Some(combined) => combined.steps.extend(plan.steps),
                    None => combined = Some(plan),
                }
            }
            let mut plan = combined.ok_or_else(|| IdeError::invalid("No workspace project to build"))?;
            plan.title = workspace.name;
            plan
        } else {
            let model = with_maven_sync_options(load(&alone()), &cache);
            launch_caches.push(cache.clone());
            outside = compile::builds_outside(&root, &model, file.as_deref());
            let mut narrowing =
                compile::Narrowing { cache: &cache, left_only: maven_beside, unchanged: HashSet::new() };
            let plan = compile::plan(
                &root,
                &model,
                kind,
                file.as_deref(),
                Some(plan_settings(&root, &settings)),
                Some(&mut narrowing),
                &token,
            );
            let mut stay = narrowing.unchanged.clone();
            if let Ok(plan) = &plan
                && file.is_none()
                && kind != BuildKind::Artifacts
                && !super::java::project_served_by_service(&model, &settings)
            {
                let steps = plan.steps.iter().filter(|s| super::java::step_served_by_service(s, &settings));
                let keys: HashSet<String> = steps.filter_map(|s| Some(s.java_build()?.1.to_owned())).collect();
                if !keys.is_empty() {
                    if kind == BuildKind::Build {
                        // It says itself what it compiles again.
                        let taken =
                            |f: &PathBuf| jbuild::build_key(&root, &model, f).is_some_and(|k| keys.contains(&k));
                        stay.extend(reported.paths().into_iter().filter(taken));
                    }
                    beside = Some((model, keys, narrowing.unchanged.clone()));
                }
            }
            let files = if unchanged { reported.paths() } else { clear_except(&stay) };
            let inputs = files.into_iter().filter(|f| unchanged || narrowing.unchanged.contains(f));
            kept = inputs.map(|f| (modified(&f), f)).collect();
            match plan {
                Ok(plan) => with_android(
                    prepare_plan(plan, &root, &settings, &docker_dir)?,
                    &launch_project,
                    &root,
                    &cache,
                    &settings,
                ),
                // No build tool: a Java project builds from its Project Structure.
                Err(e) if e.kind == ide_core::error::ErrorKind::NotFound => {
                    let (ps, roots, jdk) = structure_inputs(&root, &settings, &detected);
                    let javac = || {
                        compile::structure_plan(
                            &root,
                            &ps,
                            &roots,
                            jdk.as_ref(),
                            &settings.languages.java.language_level,
                            kind,
                            &cache,
                        )
                    };
                    let jar = ide_sdk::java::java_build_jar(&data_dir);
                    let java = if let (Some(jdk), Some(jar)) = (jdk.as_ref(), jar) {
                        let ctx = compile::StructureBuildContext {
                            root: &root,
                            ps: &ps,
                            roots: &roots,
                            jdk,
                            language_level: &settings.languages.java.language_level,
                            javac_heap_mb: settings.build.javac_heap_mb,
                            javac_vm_options: &ide_run::import::split_args(&settings.build.javac_vm_options),
                            cache: &cache,
                            jar: &jar,
                            service: &service,
                        };
                        match compile::structure_build(&ctx, kind, &token, &|ev| {
                            let _ = on_event.send(ev);
                        }) {
                            Ok(Some(res)) => {
                                if kind == BuildKind::Rebuild {
                                    for cache in launch_caches {
                                        launch_project
                                            .java_launches
                                            .for_cache(&cache)
                                            .snapshots
                                            .lock()
                                            .forget_reusable_snapshots();
                                    }
                                }
                                for (path, items) in compile::diagnostics(&res.messages) {
                                    let holds = res.success
                                        && file.is_none()
                                        && kind == BuildKind::Build
                                        && items.iter().all(|item| item.severity != ide_core::Severity::Error);
                                    reported.insert(path.clone(), holds);
                                    sink.emit(IdeEvent::Diagnostics {
                                        path: path.into(),
                                        source: compile::DIAGNOSTICS_SOURCE.into(),
                                        items,
                                    });
                                }
                                return Ok(res);
                            }
                            Ok(None) => None,
                            Err(err) if err.kind == ide_core::error::ErrorKind::Cancelled => return Err(err),
                            Err(err) => {
                                tracing::warn!(
                                    "Incremental Project Structure build failed, falling back to javac: {}",
                                    err.message
                                );
                                let _ = on_event.send(BuildEvent::Output {
                                    text: format!("Incremental build failed, falling back to javac: {}\n", err.message),
                                    stderr: true,
                                });
                                javac()?
                            }
                        }
                    } else {
                        javac()?
                    };
                    match java {
                        Some(plan) => plan,
                        None if file.is_none() => {
                            let (_, excludes) = launch_project.excluded_dirs(&settings);
                            let skip = |dir: &Path| crate::project::is_excluded_dir(&root, &excludes, dir);
                            let plan = compile::go_modules_plan(&root, kind, &skip, &token)?.ok_or(e)?;
                            prepare_plan(plan, &root, &settings, &docker_dir)?
                        }
                        None => return Err(e),
                    }
                }
                Err(e) => return Err(e),
            }
        };
        let problems = &launch_project.build_problems;
        // Replaces what a Gradle run of these modules reported, too.
        let android = plan.is_android().then(|| problems.begin(GRADLE_PROBLEMS, compile::DIAGNOSTICS_SOURCE, &sink));
        let started = std::time::SystemTime::now();
        let mut plan = plan;
        if allow_engine_changes {
            plan.allow_engine_changes();
        }
        let (mut left, mut compiled, mut stopped) = (HashSet::new(), Default::default(), None);
        let result = if let Some((model, keys, unchanged)) = beside {
            let service = super::java::ServiceBuild {
                service: &service,
                data_dir: &data_dir,
                root: &root,
                cache: &cache,
                settings: &settings,
                model: &model,
            };
            let clear = |stale: &StaleFile| {
                if clears {
                    reported.clear_where(stale, compile::DIAGNOSTICS_SOURCE, &sink);
                }
            };
            let done = run_beside_service(&service, plan, keys, &unchanged, kind, &clear, &token, &on_event);
            (left, compiled, stopped) = (done.left, done.compiled, done.stopped);
            Ok(done.result)
        } else {
            compile::run(&root, &plan, &token, &|e| {
                let _ = on_event.send(e);
            })
        };
        if kind == BuildKind::Rebuild {
            // The clean removed outputs that earlier launch snapshots still hold.
            for cache in launch_caches {
                launch_project.java_launches.for_cache(&cache).snapshots.lock().forget_reusable_snapshots();
            }
        }
        let result = result?;
        // Errors in unchanged files come from elsewhere (a missing dependency), so the next build
        // must clear them although nothing changed.
        if !result.success && outside {
            compile::forget_menu_builds(&cache);
        }
        // One of them edited meanwhile must not be recorded as built.
        let recordable = kept.iter().all(|(before, file)| modified(file) == *before);
        if result.success && single && maven_beside && kind != BuildKind::Artifacts && recordable {
            // The IDE's Java build keeps state of its own for the others.
            let mut model = with_maven_sync_options(load(&alone()), &cache);
            if let Some(maven) = &mut model.maven {
                maven.projects.retain(|p| p.aggregated || left.contains(&p.reactor_cache_key()));
            }
            compile::record_left_builds(&cache, &root, &model, started, &token);
        } else if result.success && single && kind == BuildKind::Build && recordable {
            let model = with_maven_sync_options(load(&alone()), &cache);
            compile::record_menu_build(&cache, &root, &model, file.as_deref(), started, &token);
            // Only a project build covers every changed module; after Build Module the
            // others may still be stale.
            if file.is_none() {
                compile::record_module_build(&cache, &root, &model, started, &token);
            }
        }
        if let Some(generation) = android {
            let mut messages = result.messages.clone();
            // A missing class or a failed merge names a build script, but no line in it.
            for m in &mut messages {
                m.range.get_or_insert_default();
            }
            for (path, items) in compile::diagnostics(&messages) {
                problems.publish(GRADLE_PROBLEMS, generation, compile::DIAGNOSTICS_SOURCE, &sink, &path, items);
            }
            return stopped.map_or(Ok(result), Err);
        }
        for (path, items) in compile::diagnostics(&result.messages) {
            // Only Build Project records the inputs these came from.
            let holds = result.success && file.is_none() && kind == BuildKind::Build
                || compiled.contains(&path) && items.iter().all(|item| item.severity != ide_core::Severity::Error);
            reported.insert(path.clone(), holds);
            sink.emit(IdeEvent::Diagnostics { path: path.into(), source: compile::DIAGNOSTICS_SOURCE.into(), items });
        }
        stopped.map_or(Ok(result), Err)
    })
    .await;
    host.end_request(request);
    let outcome = result?;
    // Maven generated sources (protobuf, gRPC) stay invisible to jdtls until the
    // folders the build wrote are attached. An up-to-date build skips Maven and
    // still needs this: the classes can already be on disk. The IDE's Java build
    // generates them with Maven too.
    if matches!(outcome.system, ide_build::compile::BuildSystem::Maven | ide_build::compile::BuildSystem::Javac) {
        project.lsp.sync_maven_generated_sources(&project.root).await;
    }
    refresh_changed_classes(&project.lsp, &project.documents, HashSet::new()).await;
    Ok(outcome)
}

type StaleFile<'a> = dyn Fn(&Path) -> bool + 'a;

/// What [`run_beside_service`] did.
struct BesideService {
    result: BuildResult,
    /// The keys of the builds left to their build tool.
    left: HashSet<String>,
    /// What the IDE's Java build says about these holds until it compiles them again.
    compiled: std::collections::BTreeSet<PathBuf>,
    /// Why it ended early: the result has what was done until then.
    stopped: Option<IdeError>,
}

/// Runs `plan` with the IDE's Java build in place of the steps of the builds `keys`, whose place in
/// the order it keeps. The ones it can't build run their own steps. `clear` clears the problems of
/// the files it is given a test for, once a build reports on them again; those of the `unchanged`
/// files stay.
#[allow(clippy::too_many_arguments)]
fn run_beside_service(
    service: &super::java::ServiceBuild,
    plan: compile::BuildPlan,
    keys: HashSet<String>,
    unchanged: &HashSet<PathBuf>,
    kind: BuildKind,
    clear: &dyn Fn(&StaleFile),
    token: &CancellationToken,
    on_event: &Channel<BuildEvent>,
) -> BesideService {
    let (root, model) = (service.root, service.model);
    let began = Instant::now();
    let compile::BuildPlan { system, title, steps: mut before } = plan;
    let _ = on_event.send(BuildEvent::Started { system, title: title.clone() });
    let forward = |event: BuildEvent| {
        if !matches!(event, BuildEvent::Started { .. }) {
            let _ = on_event.send(event);
        }
    };
    let taken = |s: &compile::BuildStep| s.java_build().is_some_and(|(_, key)| keys.contains(key));
    let mut own = before.split_off(before.iter().position(taken).unwrap_or(before.len()));
    let after = own.split_off(own.iter().rposition(taken).map_or(0, |last| last + 1));

    let result = BuildResult {
        system,
        title: title.clone(),
        success: false,
        errors: 0,
        warnings: 0,
        duration_ms: 0.0,
        messages: Vec::new(),
        output_dirs: Vec::new(),
        engine_changes: None,
    };
    let mut done = BesideService { result, left: HashSet::new(), compiled: Default::default(), stopped: None };
    let run = |steps: Vec<compile::BuildStep>, messages: &mut Vec<_>| -> IdeResult<bool> {
        if steps.is_empty() {
            return Ok(true);
        }
        let plan = compile::BuildPlan { system, title: title.clone(), steps };
        let built = compile::run(root, &plan, token, &forward)?;
        messages.extend(built.messages);
        Ok(built.success)
    };
    let build = || -> IdeResult<bool> {
        if !run(before, &mut done.result.messages)? {
            return Ok(false);
        }
        let built = service.build_each(keys.clone(), kind, token, &forward)?;
        let outputs = built.outputs;
        clear(&|f| outputs.compiled_sources.contains(f) || !f.is_file());
        done.compiled = outputs.compiled_sources;
        done.result.messages.extend(outputs.messages);
        done.left = built.left;
        if let Some(e) = built.stopped {
            return Err(e);
        }
        // Without these, HotSwap looks in the build tools' own folders.
        if outputs.class_paths.iter().any(|dir| dir.starts_with(service.cache)) {
            let maven = model.maven.iter().flat_map(|m| &m.projects);
            let maven = maven.flat_map(|p| ["target/classes", "target/test-classes"].map(|out| (&p.dir, out)));
            let gradle = model.gradle.iter().flat_map(|g| &g.projects).map(|p| (&p.dir, "build/classes"));
            let tools = maven.chain(gradle).map(|(dir, out)| root.join(dir).join(out));
            let dirs: std::collections::BTreeSet<PathBuf> = outputs.class_paths.into_iter().chain(tools).collect();
            done.result.output_dirs = dirs.iter().map(|dir| dir.to_string_lossy().into_owned()).collect();
        }
        if outputs.failure.is_some() {
            return Ok(false);
        }
        let left = |key: &str| done.left.contains(key);
        if !done.left.is_empty() {
            clear(&|f| !unchanged.contains(f) && jbuild::build_key(root, model, f).is_some_and(|key| left(&key)));
            own.retain(|s| s.java_build().is_some_and(|(_, key)| left(key)));
            // The steps were planned from what Maven built before.
            let broken = |s: &compile::BuildStep| s.java_build().is_some_and(|(_, key)| built.broken.contains(key));
            let own = own.into_iter().map(|s| if broken(&s) { s.whole() } else { s }).collect();
            if !run(own, &mut done.result.messages)? {
                return Ok(false);
            }
        }
        run(after, &mut done.result.messages)
    };
    match build() {
        Ok(success) => done.result.success = success,
        Err(e) => done.stopped = Some(e),
    }
    let count =
        |severity: ide_core::Severity| done.result.messages.iter().filter(|m| m.severity == severity).count() as u32;
    (done.result.errors, done.result.warnings) = (count(ide_core::Severity::Error), count(ide_core::Severity::Warning));
    done.result.duration_ms = began.elapsed().as_secs_f64() * 1000.0;
    done
}

/// A menu build by the IDE's Java build, as the Build window shows it; `None` when Maven builds.
/// `clear` clears earlier diagnostics once the service builds; its messages are published and
/// recorded in `reported`.
#[allow(clippy::too_many_arguments)]
fn service_build_result(
    service: &super::java::ServiceBuild,
    target: Target,
    kind: BuildKind,
    clear: &dyn Fn(),
    reported: &crate::build_problems::ReportedFiles,
    sink: &ide_core::SharedSink,
    token: &CancellationToken,
    on_event: &Channel<BuildEvent>,
) -> IdeResult<Option<BuildResult>> {
    let started = std::time::Instant::now();
    let title = std::sync::Mutex::new(String::new());
    let forward = |event: BuildEvent| {
        if let BuildEvent::Started { title: t, .. } = &event {
            *title.lock().unwrap() = t.clone();
        }
        let _ = on_event.send(event);
    };
    let built = service.build(target, kind, token, &forward)?;
    let Some(outputs) = built else { return Ok(None) };
    clear();
    for (path, items) in compile::diagnostics(&outputs.messages) {
        let holds = outputs.failure.is_none()
            && matches!(target, Target::Project)
            && kind == BuildKind::Build
            && items.iter().all(|item| item.severity != ide_core::Severity::Error);
        reported.insert(path.clone(), holds);
        sink.emit(IdeEvent::Diagnostics { path: path.into(), source: compile::DIAGNOSTICS_SOURCE.into(), items });
    }
    let count =
        |severity: ide_core::Severity| outputs.messages.iter().filter(|m| m.severity == severity).count() as u32;
    Ok(Some(BuildResult {
        system: compile::BuildSystem::Javac,
        title: title.into_inner().unwrap(),
        success: outputs.failure.is_none(),
        errors: count(ide_core::Severity::Error),
        warnings: count(ide_core::Severity::Warning),
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
        messages: outputs.messages,
        output_dirs: outputs.class_paths.iter().map(|p| p.to_string_lossy().into_owned()).collect(),
        engine_changes: None,
    }))
}

fn plan_compile_file(
    scope: &workspace::Scope,
    documents: &ide_workspace::Documents,
    detected: &[ide_workspace::roots::SourceFolder],
    file: &Path,
    cancel: &CancellationToken,
    on_progress: &dyn Fn(String),
) -> IdeResult<compile::BuildPlan> {
    if file.extension().is_none_or(|ext| !ext.eq_ignore_ascii_case("java")) {
        return Err(IdeError::invalid("only Java sources can be compiled as a single file"));
    }
    if !file.is_file() {
        return Err(IdeError::not_found("no Java source found for single-file compilation"));
    }
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let workspace::Scope { root, cache, settings, .. } = scope;
    let encoding = super::java::source_encoding(documents, file);
    let model = with_maven_sync_options(load(scope), cache);
    if compile::single_file_target(root, &model, file).is_ok() {
        on_progress(format!("Resolving classpath for {name}…"));
        return compile::compile_file_plan_cancellable(root, &model, file, &encoding, cancel);
    }
    if compile::has_gradle_file_target(root, &model, file) {
        on_progress(format!("Resolving classpath for {name}…"));
        return compile::gradle_compile_file_plan(root, &model, file, &encoding, cache, cancel);
    }
    let (ps, roots, jdk) = structure_inputs(root, settings, detected);
    compile::structure_compile_file_plan(
        root,
        &ps,
        &roots,
        jdk.as_ref(),
        &settings.languages.java.language_level,
        file,
        &encoding,
    )
}

/// Build › Recompile: compiles one Java source file with `javac`, streaming the
/// console and messages on `on_event`; cancellable with `cancel_request(request)`.
/// Diagnostics of `clear` (the files of the previous build) are cleared first;
/// the new messages are published as `build` diagnostics.
#[command(trust = trusted)]
pub async fn build_compile_file(
    host: &Host,
    window: &str,
    file: std::path::PathBuf,
    request: RequestId,
    clear: Vec<std::path::PathBuf>,
    on_event: Channel<BuildEvent>,
) -> IdeResult<BuildResult> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let file = ide_core::project_roots::resolve(&project.root, &file);
    let (scope, model) = {
        let (project, file) = (project.clone(), file.clone());
        blocking(move || workspace_links::scope_and_model(&project, &file, false)).await?
    };
    let scope_root = scope.root.clone();
    let detected = if scope.root == project.root {
        project.detected_roots.read().clone()
    } else {
        let root = scope.root.clone();
        blocking_value(move || ide_workspace::roots::detect(&root)).await?
    };
    let sink = project.sink.clone();
    let token = host.begin_project_request(window, request);
    let (service, data_dir) = (host.java_build.clone(), host.local_data_dir.clone());
    let documents = project.documents.clone();
    let compiled = project.clone();
    let result = blocking(move || {
        let clear = || {
            compiled.reported_files.merge(clear.clone());
            compiled.reported_files.insert(file.clone(), false);
            let targets: HashSet<&Path> = clear.iter().map(PathBuf::as_path).chain([file.as_path()]).collect();
            compiled.reported_files.clear_where(|path| targets.contains(path), compile::DIAGNOSTICS_SOURCE, &sink);
        };
        {
            if super::java::served_by_service(&scope.root, &model, &scope.settings, &file) {
                let service = super::java::ServiceBuild {
                    service: &service,
                    data_dir: &data_dir,
                    root: &scope.root,
                    cache: &scope.cache,
                    settings: &scope.settings,
                    model: &model,
                };
                let target = Target::File(&file);
                let kind = BuildKind::Build;
                if let Some(result) = service_build_result(
                    &service,
                    target,
                    kind,
                    &clear,
                    &compiled.reported_files,
                    &sink,
                    &token,
                    &on_event,
                )? {
                    return Ok(result);
                }
            }
        }
        clear();
        let plan = plan_compile_file(&scope, &documents, &detected, &file, &token, &|message| {
            let _ = on_event.send(BuildEvent::Progress { message, fraction: None });
        })?;
        let result = compile::run(&scope.root, &plan, &token, &|e| {
            let _ = on_event.send(e);
        })?;
        for (path, items) in compile::diagnostics(&result.messages) {
            compiled.reported_files.insert(path.clone(), false);
            sink.emit(IdeEvent::Diagnostics { path: path.into(), source: compile::DIAGNOSTICS_SOURCE.into(), items });
        }
        Ok::<_, IdeError>(result)
    })
    .await;
    host.end_request(request);
    let outcome = result?;
    if matches!(outcome.system, ide_build::compile::BuildSystem::Maven | ide_build::compile::BuildSystem::Javac) {
        project.lsp.sync_maven_generated_sources(&scope_root).await;
    }
    refresh_changed_classes(&project.lsp, &project.documents, HashSet::new()).await;
    Ok(outcome)
}

/// Run dotnet format: `dotnet format` on a solution or project file (`verify`:
/// `--verify-no-changes`), streaming like a build; cancellable with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn build_dotnet_format(
    host: &Host,
    window: &str,
    file: std::path::PathBuf,
    verify: bool,
    request: RequestId,
    clear: Vec<std::path::PathBuf>,
    on_event: Channel<BuildEvent>,
) -> IdeResult<BuildResult> {
    let plan = move |file: &Path| compile::dotnet_format_plan(file, verify);
    run_file_plan(host, window, file, plan, request, clear, on_event).await
}

/// Publish a .NET project: `dotnet publish <file> <options>`, streaming like a build;
/// cancellable with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn build_dotnet_publish(
    host: &Host,
    window: &str,
    file: std::path::PathBuf,
    options: Vec<String>,
    request: RequestId,
    clear: Vec<std::path::PathBuf>,
    on_event: Channel<BuildEvent>,
) -> IdeResult<BuildResult> {
    let plan = move |file: &Path| compile::dotnet_publish_plan(file, &options);
    run_file_plan(host, window, file, plan, request, clear, on_event).await
}

/// EF Core migrations: builds `startup`, then `dotnet ef <args>` on `file`, streaming like a build;
/// cancellable with `cancel_request(request)`.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn build_dotnet_ef(
    host: &Host,
    window: &str,
    file: std::path::PathBuf,
    startup: std::path::PathBuf,
    framework: String,
    args: Vec<String>,
    request: RequestId,
    clear: Vec<std::path::PathBuf>,
    on_event: Channel<BuildEvent>,
) -> IdeResult<BuildResult> {
    let startup = ide_core::project_roots::resolve(&host.project(window)?.root, &startup);
    let plan = move |file: &Path| compile::dotnet_ef_plan(file, &startup, &framework, &args);
    run_file_plan(host, window, file, plan, request, clear, on_event).await
}

/// Render a T4 template with `t4` (dotnet-t4), streaming like a build; cancellable with
/// `cancel_request(request)`. Fails with a missing-tool error when `t4` is not installed.
#[command(trust = trusted)]
pub async fn build_dotnet_t4(
    host: &Host,
    window: &str,
    file: std::path::PathBuf,
    request: RequestId,
    clear: Vec<std::path::PathBuf>,
    on_event: Channel<BuildEvent>,
) -> IdeResult<BuildResult> {
    let data = host.local_data_dir.clone();
    let program = blocking(move || {
        ide_tools::Tools::new(&data)
            .info("t4", &[])?
            .path
            .map(ide_core::IpcPath::into_path_buf)
            .ok_or_else(|| IdeError::missing_tool("t4"))
    })
    .await?;
    let plan = move |file: &Path| compile::t4_plan(&program, file);
    run_file_plan(host, window, file, plan, request, clear, on_event).await
}

/// `dotnet build` / `clean` / `restore` of a solution or project from the .NET tool window,
/// streaming like a build; cancellable with `cancel_request(request)`.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn build_dotnet_command(
    host: &Host,
    window: &str,
    file: std::path::PathBuf,
    command: compile::DotnetCommand,
    options: Vec<String>,
    request: RequestId,
    clear: Vec<std::path::PathBuf>,
    on_event: Channel<BuildEvent>,
) -> IdeResult<BuildResult> {
    let plan = move |file: &Path| compile::dotnet_command_plan(file, command, &options);
    run_file_plan(host, window, file, plan, request, clear, on_event).await
}

/// Cleans the Unreal Engine project in the folder `dir`, streaming like a build; cancellable with
/// `cancel_request(request)`. As in [`build_run`], the engine's own files need `allow_engine_changes`.
#[command(trust = trusted)]
pub async fn build_unreal_clean(
    host: &Host,
    window: &str,
    dir: std::path::PathBuf,
    allow_engine_changes: bool,
    request: RequestId,
    clear: Vec<std::path::PathBuf>,
    on_event: Channel<BuildEvent>,
) -> IdeResult<BuildResult> {
    let plan = move |dir: &Path| {
        let mut plan = compile::unreal_clean_plan(dir)?;
        if allow_engine_changes {
            plan.allow_engine_changes();
        }
        Ok(plan)
    };
    run_file_plan(host, window, dir, plan, request, clear, on_event).await
}

async fn run_file_plan(
    host: &Host,
    window: &str,
    file: std::path::PathBuf,
    plan: impl FnOnce(&Path) -> IdeResult<compile::BuildPlan> + Send + 'static,
    request: RequestId,
    clear: Vec<std::path::PathBuf>,
    on_event: Channel<BuildEvent>,
) -> IdeResult<BuildResult> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let (root, sink) = (project.root.clone(), project.sink.clone());
    let file = ide_core::project_roots::resolve(&root, &file);
    let token = host.begin_project_request(window, request);
    let result = blocking(move || {
        for path in clear {
            sink.emit(IdeEvent::Diagnostics {
                path: path.into(),
                source: compile::DIAGNOSTICS_SOURCE.into(),
                items: Vec::new(),
            });
        }
        let plan = plan(&file)?;
        let result = compile::run(&root, &plan, &token, &|e| {
            let _ = on_event.send(e);
        })?;
        for (path, items) in compile::diagnostics(&result.messages) {
            sink.emit(IdeEvent::Diagnostics { path: path.into(), source: compile::DIAGNOSTICS_SOURCE.into(), items });
        }
        Ok::<_, IdeError>(result)
    })
    .await;
    host.end_request(request);
    refresh_changed_classes(&project.lsp, &project.documents, HashSet::new()).await;
    result
}

#[cfg(test)]
mod reimport_tests {
    use super::*;

    #[test]
    fn an_offline_reload_leaves_java_analyzer_alone() {
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        std::fs::write(root.join("pom.xml"), "<project><artifactId>app</artifactId></project>").unwrap();
        let scope = workspace::Scope::alone(root.clone(), root.join("cache"), Settings::default());
        let model = load(&scope);
        let scopes = [scope];
        let files = |offline| reimport_files(&root, &scopes, &model, BuildTool::Maven, None, offline);
        assert_eq!(files(false), [root.join("pom.xml")]);
        assert!(files(true).is_empty());
    }
}

#[cfg(test)]
mod maven_sync_options_tests {
    use super::*;

    #[test]
    fn maven_offline_and_profiles_apply_to_ide_builds_and_web_plans() {
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        let cache = root.join("cache");
        std::fs::write(
            root.join("pom.xml"),
            "<project><groupId>g</groupId><artifactId>app</artifactId><version>1</version><packaging>war</packaging></project>",
        )
        .unwrap();
        let scope = workspace::Scope::alone(root.clone(), cache.clone(), Settings::default());

        let online = with_maven_sync_options(load(&scope), &cache);
        let online_opts = &online.maven.as_ref().unwrap().projects[0].options;
        assert!(!online_opts.iter().any(|a| matches!(a.as_str(), "-o" | "--offline")), "{online_opts:?}");
        let online_plan =
            compile::plan(&root, &online, BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert!(!online_plan.steps[0].args.iter().any(|a| a == "-o"), "{:?}", online_plan.steps[0].args);

        ide_build::save_maven_offline(&cache, true).unwrap();
        ide_build::save_maven_profiles(&cache, &["dev".into(), "!it".into()]).unwrap();
        let offline = with_maven_sync_options(load(&scope), &cache);
        let offline_opts = &offline.maven.as_ref().unwrap().projects[0].options;
        assert!(offline_opts.iter().any(|a| a == "-o"), "{offline_opts:?}");
        assert!(offline_opts.iter().any(|a| a == "-Pdev,!it"), "{offline_opts:?}");

        let offline_plan =
            compile::plan(&root, &offline, BuildKind::Build, None, None, None, &CancellationToken::new()).unwrap();
        assert!(offline_plan.steps[0].args.iter().any(|a| a == "-o"), "{:?}", offline_plan.steps[0].args);
        assert!(offline_plan.steps[0].args.iter().any(|a| a == "-Pdev,!it"), "{:?}", offline_plan.steps[0].args);

        let web = ide_build::web::build(&root, &offline, "maven:pom.xml", &cache.join("web")).unwrap();
        assert!(web.args.iter().any(|a| a == "-o"), "{:?}", web.args);
        assert!(web.args.iter().any(|a| a == "-Pdev,!it"), "{:?}", web.args);

        let app_update = ide_build::application_update::plan(&root, &offline, &root, &cache.join("app")).unwrap();
        assert!(app_update.args.iter().any(|a| a == "-o"), "{:?}", app_update.args);
        assert!(app_update.args.iter().any(|a| a == "-Pdev,!it"), "{:?}", app_update.args);

        // Existing `-o` or `--offline` flags are not duplicated.
        for existing in ["-o", "--offline"] {
            let mut seeded = load(&scope);
            seeded.maven.as_mut().unwrap().projects[0].options.push(existing.into());
            let seeded = with_maven_sync_options(seeded, &cache);
            let opts = &seeded.maven.as_ref().unwrap().projects[0].options;
            assert_eq!(opts.iter().filter(|a| matches!(a.as_str(), "-o" | "--offline")).count(), 1, "{opts:?}");
        }

        ide_build::save_maven_offline(&cache, false).unwrap();
        let back_online = with_maven_sync_options(load(&scope), &cache);
        let back_opts = &back_online.maven.as_ref().unwrap().projects[0].options;
        assert!(!back_opts.iter().any(|a| matches!(a.as_str(), "-o" | "--offline")), "{back_opts:?}");
        assert!(back_opts.iter().any(|a| a == "-Pdev,!it"), "{back_opts:?}");
    }
}

#[cfg(all(test, unix))]
mod published_model_tests {
    use super::*;

    #[test]
    fn a_reload_without_its_reply_publishes_what_the_whole_model_would() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("workspace");
        let pom = |dir: &Path, body: &str| {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(
                dir.join("pom.xml"),
                format!("<project><groupId>g</groupId>{body}<version>1</version></project>"),
            )
            .unwrap();
        };
        let reactor = base.join("reactor");
        pom(
            &reactor,
            "<artifactId>parent</artifactId><packaging>pom</packaging><modules><module>a</module><module>hidden</module></modules>
             <profiles><profile><id>extra</id><modules><module>extra</module></modules></profile></profiles>",
        );
        pom(
            &reactor.join("a"),
            "<artifactId>a</artifactId><properties><project.build.sourceEncoding>GBK</project.build.sourceEncoding></properties>",
        );
        pom(&reactor.join("hidden"), "<artifactId>hidden</artifactId>");
        pom(&reactor.join("extra"), "<artifactId>extra</artifactId>");
        let single = base.join("single");
        pom(
            &single,
            "<artifactId>single</artifactId><properties><project.build.sourceEncoding>ISO-8859-15</project.build.sourceEncoding></properties>",
        );
        let mut hidden = Settings::default();
        hidden.languages.java.maven.unlinked_projects = vec!["hidden/pom.xml".into()];
        let scopes = [
            workspace::Scope::alone(reactor.clone(), base.join("cache/reactor"), hidden),
            workspace::Scope::alone(single.clone(), base.join("cache/single"), Settings::default()),
        ];
        ide_build::save_maven_profiles(&scopes[0].cache, &["extra".into()]).unwrap();
        // A synced cache adds the resolved dependencies the declared projects leave out.
        for (scope, artifacts) in scopes.iter().zip([&["parent", "a", "extra"][..], &["single"]]) {
            let tree: String = artifacts
                .iter()
                .map(|a| {
                    format!("[INFO] --- dependency:3.8.1:tree (default-cli) @ {a} ---\n[INFO] g:{a}:jar:1\n[INFO] \\- g:lib:jar:1-SNAPSHOT:compile\n")
                })
                .collect();
            std::fs::write(scope.root.join("tree.txt"), tree).unwrap();
            std::fs::write(scope.root.join("mvnw"), "#!/bin/sh\ncat \"$(dirname \"$0\")/tree.txt\"\n").unwrap();
            std::fs::set_permissions(scope.root.join("mvnw"), std::fs::Permissions::from_mode(0o755)).unwrap();
            let current = load(scope);
            let profiles = ide_build::maven_profiles(&scope.cache);
            let options = sync_options(scope, &current, true, &profiles);
            ide_build::sync_maven(&scope.root, &scope.cache, &options, &CancellationToken::new(), &|_| {}).unwrap();
        }
        let whole = workspace::load_scopes(&root, &scopes);
        let resolved = whole.maven.as_ref().unwrap().projects.iter().filter(|p| !p.dependencies.is_empty()).count();
        assert_eq!(resolved, 4, "every project has its synced dependencies");
        let declared = |p: &ide_build::MavenProject| {
            (p.pom.clone(), p.dir.clone(), p.project_root.clone(), p.modules.clone(), p.source_encoding.clone())
        };
        let projects = |m: &BuildModel| m.maven.as_ref().unwrap().projects.iter().map(declared).collect::<Vec<_>>();
        assert_eq!(projects(&whole).len(), 4, "a, extra and the parent of the reactor, and the single project");
        for member in [&reactor, &single] {
            let dir = ide_core::ipc_path::to_ipc(member);
            for offline in [true, false] {
                let model = published_model(&root, &scopes, BuildTool::Maven, Some(&dir), offline, true);
                assert_eq!(projects(&model), projects(&whole));
                assert_eq!(
                    source_encoding::pom_encodings(&root, &model),
                    source_encoding::pom_encodings(&root, &whole)
                );
                for dir in [None, Some(dir.as_str())] {
                    assert_eq!(
                        workspace::update_files(&root, &scopes, &model, BuildTool::Maven, dir),
                        workspace::update_files(&root, &scopes, &whole, BuildTool::Maven, dir),
                    );
                    assert_eq!(
                        reimport_files(&root, &scopes, &model, BuildTool::Maven, dir, offline),
                        reimport_files(&root, &scopes, &whole, BuildTool::Maven, dir, offline),
                    );
                }
                // Online, the reloaded member's projects are whole: their snapshot sources are refreshed.
                let own = |m: &BuildModel| {
                    m.maven
                        .clone()
                        .unwrap()
                        .projects
                        .into_iter()
                        .filter(|p| p.project_root.as_deref() == Some(&dir))
                        .collect::<Vec<_>>()
                };
                if !offline {
                    assert_eq!(own(&model), own(&whole));
                }
            }
        }
        assert_eq!(published_model(&root, &scopes, BuildTool::Maven, None, true, false), whole);
        assert_eq!(
            published_model(&root, &scopes, BuildTool::Gradle, None, true, true),
            whole,
            "Gradle publishes the whole model"
        );
    }
}

#[cfg(test)]
mod junit_report_module_tests {
    use super::*;

    #[test]
    fn maven_reports_use_the_declared_reactor_not_every_nested_pom() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("workspace");
        let scope = workspace::Scope::alone(root.clone(), base.join("cache"), Settings::default());
        let write = |dir: &Path, contents: &str| {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("pom.xml"), format!("<project><artifactId>demo</artifactId>{contents}</project>"))
                .unwrap();
        };
        let module = root.join("module");
        let nested = module.join("nested");
        let sibling = base.join("sibling");
        let profile = root.join("profile");
        write(
            &root,
            "<modules><module>module</module><module>../sibling</module></modules>
            <profiles><profile><id>extra</id><modules><module>profile</module></modules></profile></profiles>",
        );
        write(&module, "<modules><module>nested</module></modules>");
        for dir in [&nested, &sibling, &profile, &root.join("unrelated")] {
            write(dir, "");
        }
        let modules = |dir: &Path| {
            let mut modules = junit_report_modules(&scope, dir, BuildTool::Maven);
            modules.sort();
            modules
        };
        assert_eq!(modules(&root), [sibling.clone(), root.clone(), module.clone(), nested.clone()]);
        assert_eq!(modules(&module), [module.clone(), nested.clone()]);
        ide_build::save_maven_profiles(&scope.cache, &["extra".into()]).unwrap();
        assert_eq!(modules(&root), [sibling, root, module, nested, profile]);
    }

    #[test]
    fn maven_reports_cover_the_modules_of_profiles_maven_turns_on_by_itself() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("workspace");
        let jdk = base.join("jdk-21");
        std::fs::create_dir_all(jdk.join("bin")).unwrap();
        std::fs::write(jdk.join("bin").join(if cfg!(windows) { "java.exe" } else { "java" }), "").unwrap();
        std::fs::write(jdk.join("release"), "JAVA_VERSION=\"21.0.4\"\n").unwrap();
        let mut settings = Settings::default();
        settings.languages.java.maven.runner_jre = jdk.to_string_lossy().into_owned();
        settings.languages.java.maven.user_settings = base.join("settings.xml").to_string_lossy().into_owned();
        let scope = workspace::Scope::alone(root.clone(), base.join("cache"), settings);
        let family = if cfg!(windows) {
            "windows"
        } else if cfg!(target_os = "macos") {
            "mac"
        } else {
            "unix"
        };
        let profile = |id: &str, activation: &str| {
            format!("<profile><id>{id}</id>{activation}<modules><module>{id}</module></modules></profile>")
        };
        let profiles = [
            profile("extras", "<activation><property><name>!quick</name></property></activation>"),
            profile("native", &format!("<activation><os><family>{family}</family></os></activation>")),
            profile("docs", "<activation><file><exists>${basedir}/docs-src</exists></file></activation>"),
            profile("modern", "<activation><jdk>[17,)</jdk></activation>"),
            profile("current", "<activation><jdk>[21.0.4,21.0.5)</jdk></activation>"),
            profile("future", "<activation><jdk>21.0.5</jdk></activation>"),
            profile("it", ""),
        ];
        std::fs::create_dir_all(root.join("docs-src")).unwrap();
        std::fs::write(
            root.join("pom.xml"),
            format!(
                "<project><artifactId>root</artifactId><modules><module>core</module></modules><profiles>{}</profiles></project>",
                profiles.concat()
            ),
        )
        .unwrap();
        for module in ["core", "extras", "native", "docs", "modern", "current", "future", "it"] {
            std::fs::create_dir_all(root.join(module)).unwrap();
            std::fs::write(root.join(module).join("pom.xml"), "<project><artifactId>m</artifactId></project>").unwrap();
        }
        std::fs::create_dir_all(root.join(".mvn")).unwrap();
        std::fs::write(root.join(".mvn/maven.config"), "-Pit\n").unwrap();

        let mut modules = junit_report_modules(&scope, &root, BuildTool::Maven);
        modules.sort();
        let mut expected: Vec<PathBuf> =
            ["core", "current", "docs", "extras", "it", "modern", "native"].iter().map(|m| root.join(m)).collect();
        expected.push(root);
        expected.sort();
        assert_eq!(modules, expected);
    }

    #[test]
    fn gradle_reports_use_the_owning_build_not_independent_linked_builds() {
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        let independent = root.join("independent");
        let child = root.join("child");
        let nested = child.join("nested");
        for dir in [&root, &independent, &child, &nested] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("build.gradle"), "").unwrap();
        }
        std::fs::write(root.join("settings.gradle"), "include ':child', ':child:nested'").unwrap();
        std::fs::write(independent.join("settings.gradle"), "rootProject.name = 'other'").unwrap();
        let mut settings = Settings::default();
        settings.languages.java.gradle.linked_projects =
            Some(vec![root.to_string_lossy().into_owned(), independent.to_string_lossy().into_owned()]);
        let scope = workspace::Scope::alone(root.clone(), root.join("cache"), settings);
        let modules = |dir: &Path| {
            let mut modules = junit_report_modules(&scope, dir, BuildTool::Gradle);
            modules.sort();
            modules
        };
        assert_eq!(modules(&root), [root.clone(), child.clone(), nested.clone()]);
        assert_eq!(modules(&child), [root, child, nested]);
        assert_eq!(modules(&independent), [independent]);
    }
}

#[cfg(test)]
mod build_tool_settings_tests {
    use super::*;

    fn load(root: &Path, cache: &Path, settings: &Settings) -> BuildModel {
        super::load(&workspace::Scope::alone(root.into(), cache.into(), settings.clone()))
    }

    #[cfg(unix)]
    #[test]
    fn cmake_configurations_get_their_toolchains_environment_file() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("env.sh");
        std::fs::write(&script, "export OPENIDEA_CMAKE_ENV=cross\nexport PROFILE=toolchain\n").unwrap();
        let mut settings = Settings::default();
        settings.toolchains = vec![
            ide_core::settings::Toolchain { name: "Default".into(), ..Default::default() },
            ide_core::settings::Toolchain {
                name: "Cross".into(),
                environment_file: script.to_string_lossy().into_owned(),
                ..Default::default()
            },
        ];
        let config = |toolchain: &str| -> ide_run::RunConfig {
            serde_json::from_value(serde_json::json!({
                "id":"app","name":"app","kind":"cmake-application","command":"build/app","args":[],
                "env":{"PROFILE":"release"},"detected":true,"isTest":false,"debugAdapter":null,
                "params":{"cmakeToolchain":toolchain}
            }))
            .unwrap()
        };
        let mut cross = config("Cross");
        apply_cmake_toolchain(&mut cross, &settings).unwrap();
        assert_eq!(cross.env["OPENIDEA_CMAKE_ENV"], "cross");
        assert_eq!(cross.env["PROFILE"], "release");
        let mut default = config("");
        apply_cmake_toolchain(&mut default, &settings).unwrap();
        assert!(!default.env.contains_key("OPENIDEA_CMAKE_ENV"));
        // Without profiles, a found build directory's configurations get the default
        // toolchain's environment file.
        settings.toolchains.swap(0, 1);
        let mut found = config("");
        found.extras.params.remove("cmakeToolchain");
        found.id = "cmake:build:Debug:app".into();
        apply_cmake_toolchain(&mut found, &settings).unwrap();
        assert_eq!(found.env["OPENIDEA_CMAKE_ENV"], "cross");
        let mut other = config("");
        other.extras.params.remove("cmakeToolchain");
        other.id = "make:app".into();
        apply_cmake_toolchain(&mut other, &settings).unwrap();
        assert!(!other.env.contains_key("OPENIDEA_CMAKE_ENV"));
    }

    #[test]
    fn cmake_builds_keep_target_configuration_environment_and_directory() {
        let root = tempfile::tempdir().unwrap();
        let member = root.path().join("nested project");
        std::fs::create_dir_all(&member).unwrap();
        let config = |id: &str, args: &[&str]| -> ide_run::RunConfig {
            serde_json::from_value(serde_json::json!({
                "id":id,"name":id,"kind":"cmake","command":"custom-cmake",
                "args":args,"cwd":"nested project","env":{"PROFILE":"release"},
                "detected":true,"isTest":false,"debugAdapter":null
            }))
            .unwrap()
        };
        let configure = config("configure", &["-S", ".", "-B", "release", "-G", "Ninja"]);
        let mut build =
            config("target", &["--build", "release", "--target", "hello", "--config", "Release", "-j", "8"]);
        build.extras.before_launch.push(ide_run::BeforeLaunchTask {
            kind: "build".into(),
            target: "configure".into(),
            ..Default::default()
        });
        let configs = [configure, build];
        for kind in [BuildKind::Build, BuildKind::Rebuild] {
            let plan = cmake_plan(root.path(), kind, &configs, "target", &Settings::default(), root.path()).unwrap();
            assert_eq!(plan.system, compile::BuildSystem::CMake);
            assert_eq!(plan.steps.len(), 2);
            assert_eq!(plan.steps[0].args, configs[0].args);
            let mut args = configs[1].args.clone();
            if kind == BuildKind::Rebuild {
                args.insert(2, "--clean-first".into());
            }
            assert_eq!(plan.steps[1].args, args);
            for step in plan.steps {
                assert_eq!(step.program, "custom-cmake");
                assert_eq!(step.cwd, member);
                assert_eq!(step.env["PROFILE"], "release");
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn build_project_compiles_deep_go_modules_without_a_workspace_file() {
        if ide_core::process::find_executable("go", &ide_core::tool_path::search_path()).is_none() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        for name in ["services/team/notes/api", "shared"] {
            let dir = root.join(name);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("go.mod"), format!("module example.com/{name}\ngo 1.22\n")).unwrap();
            std::fs::write(dir.join("lib.go"), "package lib\n").unwrap();
        }
        let host = Host::new(crate::HostConfig::for_test(&base));
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let steps = Arc::new(Mutex::new(Vec::new()));
        let sink = steps.clone();
        let events = Channel::new(move |event| {
            if let BuildEvent::Step { cwd, .. } = event {
                sink.lock().unwrap().push(PathBuf::from(cwd));
            }
        });
        let built =
            build_run(&host, "main", BuildKind::Build, None, None, false, RequestId::next(), vec![], events).await;
        host.shutdown().await;
        let built = built.unwrap();
        assert_eq!(built.system, compile::BuildSystem::Go);
        assert!(built.success, "{:?}", built.messages);
        assert_eq!(*steps.lock().unwrap(), [root.join("services/team/notes/api"), root.join("shared")]);
    }

    #[test]
    fn go_build_reports_the_configured_sdk_and_the_required_version() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let go = root.join("sdk/bin").join(format!("go{}", std::env::consts::EXE_SUFFIX));
        std::fs::create_dir_all(go.parent().unwrap()).unwrap();
        std::fs::write(&go, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&go, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::write(root.join("sdk/VERSION"), "go1.24.13").unwrap();
        std::fs::write(root.join("go.mod"), "module demo\ngo 1.25.2\n").unwrap();
        let mut settings = Settings::default();
        settings.languages.go.goroot = "sdk".into();
        settings.languages.go.modules.env.insert("GOWORK".into(), "off".into());
        settings.languages.go.modules.env.insert("GOTOOLCHAIN".into(), "local".into());
        let plan = compile::plan(
            root,
            &Default::default(),
            BuildKind::Build,
            None,
            None,
            None,
            &ide_core::CancellationToken::new(),
        )
        .unwrap();
        let err = prepare_plan(plan, root, &settings, root).unwrap_err();
        assert!(err.message.contains("1.24.13") && err.message.contains("1.25.2"), "{err}");
    }

    #[test]
    fn builds_apply_the_same_explicit_toolchains_as_runs() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let tool = |name: &str| format!("{name}{}", std::env::consts::EXE_SUFFIX);
        for name in ["cargo", "go"] {
            let path = root.join("sdk").join("bin").join(tool(name));
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        let mut settings = Settings::default();
        settings.languages.rust.toolchain = "sdk".into();
        settings.languages.go.goroot = "sdk".into();
        settings.languages.go.build_tags.custom = "integration".into();
        settings.languages.node.package_manager = "yarn".into();
        for (marker, source, program) in [
            (
                "Cargo.toml",
                "[package]\nname='demo'\nversion='0.1.0'",
                root.join("sdk").join("bin").join(tool("cargo")).to_string_lossy().into_owned(),
            ),
            ("go.mod", "module demo", root.join("sdk").join("bin").join(tool("go")).to_string_lossy().into_owned()),
            ("package.json", r#"{"scripts":{"build":"echo built"},"packageManager":"pnpm@10"}"#, "yarn".into()),
        ] {
            let dir = root.join(marker.replace('.', "-"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(marker), source).unwrap();
            let plan = prepare_plan(
                compile::plan(
                    &dir,
                    &Default::default(),
                    BuildKind::Artifacts,
                    None,
                    None,
                    None,
                    &ide_core::CancellationToken::new(),
                )
                .unwrap(),
                root,
                &settings,
                root,
            )
            .unwrap();
            assert_eq!(plan.steps[0].program, program);
            assert_eq!(plan.steps[0].cwd, dir);
            if marker == "go.mod" {
                assert!(plan.steps[0].args.contains(&"-tags=integration".into()));
            }
        }
    }

    #[test]
    fn linking_retains_the_implicit_build_and_unlinking_all_stays_empty() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for name in ["a", "b", "excluded"] {
            std::fs::create_dir(root.join(name)).unwrap();
            std::fs::write(root.join(name).join("settings.gradle"), format!("rootProject.name = '{name}'")).unwrap();
        }
        let mut settings = Settings::default();
        settings.project_structure.excluded.push("excluded".into());
        let linked = linked_gradle_paths(&root, &settings, &["b/settings.gradle".into()], true).unwrap();
        assert_eq!(linked, ["a", "b"]);
        settings.languages.java.gradle.linked_projects = Some(linked);
        assert_eq!(linked_gradle_paths(&root, &settings, &["b".into()], true).unwrap(), ["a", "b"]);
        assert!(linked_gradle_paths(&root, &settings, &["missing".into()], true).is_err());
        settings.languages.java.gradle.linked_projects =
            Some(vec!["./a".into(), root.join("b").to_string_lossy().into_owned()]);
        settings.languages.java.gradle.linked_projects =
            Some(linked_gradle_paths(&root, &settings, &["a".into()], false).unwrap());
        assert_eq!(settings.languages.java.gradle.linked_projects.as_ref().unwrap(), &["b"]);
        settings.languages.java.gradle.linked_projects =
            Some(linked_gradle_paths(&root, &settings, &["b".into()], false).unwrap());
        assert!(ide_build::gradle::load_linked(&root, &settings.languages.java.gradle).is_empty());
        assert!(root.join("a/settings.gradle").is_file());
        assert!(root.join("b/settings.gradle").is_file());
    }

    #[test]
    fn settings_resolve_each_linked_builds_own_wrapper() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let mut settings = Settings::default();
        settings.languages.java.gradle.linked_projects = Some(vec!["a".into(), "b".into()]);
        let executable = if cfg!(windows) { "gradlew.bat" } else { "gradlew" };
        for dir in ["a", "b"] {
            std::fs::create_dir(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("build.gradle"), "plugins { id 'java' }").unwrap();
            std::fs::write(root.join(dir).join(executable), "").unwrap();
        }
        let model = load(&root, &root.join("cache"), &settings);
        assert_eq!(model.gradle.len(), 2);
        for g in model.gradle {
            assert_eq!(g.command, root.join(&g.dir).join(executable).to_string_lossy());
        }
    }

    #[test]
    fn model_for_maven_sync_goals_and_compile_uses_runner_jre() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::write(root.join("pom.xml"),
            r#"<project><modelVersion>4.0.0</modelVersion><groupId>test</groupId><artifactId>app</artifactId><version>1</version></project>"#
        ).unwrap();
        for name in ["project-jdk", "runner-jdk"] {
            let home = root.join(name);
            std::fs::create_dir_all(home.join("bin")).unwrap();
            std::fs::write(home.join("bin").join(if cfg!(windows) { "java.exe" } else { "java" }), "").unwrap();
            std::fs::write(home.join("release"), "JAVA_VERSION=\"21\"\n").unwrap();
        }
        let mut settings = Settings::default();
        settings.languages.java.jdk = "project-jdk".into();
        for runner in ["", "runner-jdk"] {
            settings.languages.java.maven.runner_jre = runner.into();
            let expected = root.join(if runner.is_empty() { "project-jdk" } else { runner });
            let model = load(&root, &root.join("cache"), &settings);
            assert_eq!(model.maven.as_ref().unwrap().projects[0].env["JAVA_HOME"], expected.to_string_lossy());
            let plan =
                compile::plan(&root, &model, BuildKind::Build, None, None, None, &ide_core::CancellationToken::new())
                    .unwrap();
            assert!(!plan.steps.is_empty());
            for step in plan.steps {
                assert_eq!(step.env["JAVA_HOME"], expected.to_string_lossy());
            }
        }
    }

    #[test]
    fn build_project_does_not_fall_back_to_an_ignored_root_pom() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("pom.xml"), "<project/>").unwrap();
        let mut settings = Settings::default();
        settings.languages.java.maven.auto_discover = false;
        let plan = |settings: &Settings| {
            let model = load(root, &root.join("cache"), settings);
            compile::plan(
                root,
                &model,
                BuildKind::Build,
                None,
                Some(plan_settings(root, settings)),
                None,
                &ide_core::CancellationToken::new(),
            )
        };
        assert!(plan(&settings).is_err());
        settings.languages.java.maven.linked_projects.push("pom.xml".into());
        assert_eq!(plan(&settings).unwrap().system, compile::BuildSystem::Maven);
    }

    #[test]
    fn maven_discovery_respects_exclusions_but_keeps_links_and_modules() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for dir in ["scratch/tool", "services/copy", "services/app", "services/app/child"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            let modules = if dir == "services/app" { "<modules><module>child</module></modules>" } else { "" };
            let id = dir.rsplit('/').next().unwrap();
            let pom = format!(
                "<project><groupId>g</groupId><artifactId>{id}</artifactId><version>1</version>{modules}</project>"
            );
            std::fs::write(root.join(dir).join("pom.xml"), pom).unwrap();
        }
        let projects = |settings: &Settings| {
            let model = load_synced(&workspace::Scope::alone(root.clone(), root.join("cache"), settings.clone()));
            let mut dirs: Vec<_> = model.maven.unwrap().projects.into_iter().map(|p| p.dir).collect();
            dirs.sort();
            dirs
        };
        let mut settings = Settings::default();
        settings.project_structure.excluded = vec!["scratch/".into(), "services/app/child".into()];
        settings.files.exclude = vec!["copy".into()];
        assert_eq!(projects(&settings), ["services/app", "services/app/child"]);
        settings.languages.java.maven.linked_projects.push("scratch/tool/pom.xml".into());
        assert_eq!(projects(&settings), ["scratch/tool", "services/app", "services/app/child"]);
        settings.files.exclude.clear();
        settings.languages.java.maven.linked_projects.clear();
        settings.project_structure.excluded.clear();
        assert_eq!(projects(&settings), ["scratch/tool", "services/app", "services/app/child", "services/copy"]);
        settings.project_structure.excluded = vec!["scratch".into(), "services".into()];
        assert!(!has_maven_projects(&root, &settings));
        assert!(load(&root, &root.join("cache"), &settings).maven.is_none());
        settings.languages.java.maven.linked_projects.push("scratch/tool/pom.xml".into());
        assert!(has_maven_projects(&root, &settings));
        assert_eq!(projects(&settings), ["scratch/tool"]);
    }

    /// Changing Project JDK updates the next Maven build without reopening the project.
    #[test]
    fn changing_project_jdk_updates_the_next_maven_build() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::write(
            root.join("pom.xml"),
            r#"<project><modelVersion>4.0.0</modelVersion><groupId>test</groupId><artifactId>app</artifactId><version>1</version></project>"#,
        )
        .unwrap();
        for (name, version) in [("jdk8", "1.8"), ("jdk21", "21")] {
            let home = root.join(name);
            std::fs::create_dir_all(home.join("bin")).unwrap();
            std::fs::write(home.join("bin").join(if cfg!(windows) { "java.exe" } else { "java" }), "").unwrap();
            std::fs::write(home.join("release"), format!("JAVA_VERSION=\"{version}\"\n")).unwrap();
        }

        let mut settings = Settings::default();
        settings.languages.java.maven.runner_jre.clear();
        for name in ["jdk8", "jdk21"] {
            settings.languages.java.jdk = name.into();
            let expected = root.join(name);
            let model = load(&root, &root.join("cache"), &settings);
            assert_eq!(model.maven.as_ref().unwrap().projects[0].env["JAVA_HOME"], expected.to_string_lossy());
            let plan =
                compile::plan(&root, &model, BuildKind::Build, None, None, None, &ide_core::CancellationToken::new())
                    .unwrap();
            assert!(!plan.steps.is_empty());
            for step in plan.steps {
                assert_eq!(step.env["JAVA_HOME"], expected.to_string_lossy());
            }
        }
    }

    /// Each root (a project, or a member of a workspace) with its own JDK and a linked reactor.
    #[cfg(unix)]
    #[test]
    fn a_maven_sync_is_current_for_the_jdk_of_its_root() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let mvn = base.join("maven/bin/mvn");
        std::fs::create_dir_all(mvn.parent().unwrap()).unwrap();
        std::fs::write(&mvn, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&mvn, std::fs::Permissions::from_mode(0o755)).unwrap();
        for (name, version) in [("jdk8", "1.8"), ("jdk17", "17"), ("jdk21", "21")] {
            let home = base.join(name);
            std::fs::create_dir_all(home.join("bin")).unwrap();
            std::fs::write(home.join("bin/java"), "").unwrap();
            std::fs::write(home.join("release"), format!("JAVA_VERSION=\"{version}\"\n")).unwrap();
        }
        let reactor = |dir: &Path, jdk: &str| {
            std::fs::create_dir_all(dir.join("extra")).unwrap();
            let pom = format!(
                "<project><groupId>g</groupId><artifactId>a</artifactId><version>1</version><packaging>pom</packaging>\
                 <profiles><profile><id>p</id><activation><jdk>{jdk}</jdk></activation>\
                 <modules><module>extra</module></modules></profile></profiles></project>"
            );
            std::fs::write(dir.join("pom.xml"), pom).unwrap();
            let module = "<project><groupId>g</groupId><artifactId>extra</artifactId><version>1</version></project>";
            std::fs::write(dir.join("extra/pom.xml"), module).unwrap();
        };
        let scope = |name: &str, jdk: &str| {
            let mut settings = Settings::default();
            settings.languages.java.jdk = base.join(jdk).to_string_lossy().into_owned();
            settings.languages.java.maven.home = base.join("maven").to_string_lossy().into_owned();
            settings.languages.java.maven.linked_projects = vec!["linked/pom.xml".into()];
            (base.join(name), base.join(name).join("cache"), settings)
        };
        let maven = |(root, cache, settings): &(PathBuf, PathBuf, Settings)| {
            load(root, cache, settings).maven.map(|m| (m.projects.len(), m.stale)).unwrap()
        };
        let scopes = [scope("first", "jdk8"), scope("second", "jdk17"), scope("third", "jdk21")];
        for scope in &scopes {
            let (root, cache, settings) = scope;
            reactor(root, "[11,)");
            reactor(&root.join("linked"), "[21,)");
            let current = load(root, cache, settings);
            let scope = workspace::Scope::alone(root.clone(), cache.clone(), settings.clone());
            let options = sync_options(&scope, &current, false, &[]);
            ide_build::sync_maven(root, cache, &options, &ide_core::CancellationToken::new(), &|_| {}).unwrap();
        }
        assert_eq!(scopes.each_ref().map(maven), [(2, false), (3, false), (4, false)]);
        assert_eq!(maven(&scope("second", "jdk8")), (2, true));
        assert_eq!(maven(&scope("second", "jdk21")), (4, true));
    }

    #[test]
    fn model_for_sync_tasks_and_compile_uses_gradle_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.gradle"), "plugins { id 'java' }").unwrap();
        let wrapper = root.join(if cfg!(windows) { "gradlew.bat" } else { "gradlew" });
        std::fs::write(&wrapper, "").unwrap();
        let mut settings = Settings::default();
        let default = load(root, &root.join("cache"), &settings).gradle.remove(0);
        assert_eq!(default.command, wrapper.to_string_lossy());
        settings.languages.java.gradle.jvm = "jdk21".into();
        settings.languages.java.gradle.user_home = "user-home".into();
        settings.languages.java.gradle.distribution = ide_core::settings::GradleDistribution::Local;
        settings.languages.java.gradle.home = "gradle-install".into();
        let model = load(root, &root.join("cache"), &settings).gradle.remove(0);
        assert_eq!(
            model.command,
            root.join("gradle-install")
                .join("bin")
                .join(if cfg!(windows) { "gradle.bat" } else { "gradle" })
                .to_string_lossy()
        );
        assert_eq!(model.env["JAVA_HOME"], root.join("jdk21").to_string_lossy());
        assert_eq!(model.env["GRADLE_USER_HOME"], root.join("user-home").to_string_lossy());
    }

    #[test]
    fn recompile_uses_the_encoding_the_editor_reads_for_each_file() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let mut settings = Settings::default();
        settings.editor.encodings.project = "gbk".into();
        let documents = ide_workspace::Documents::new(
            Arc::new(ide_core::NullSink),
            Box::new(|_, _| ide_core::LanguageId::plain_text()),
        );
        documents.set_file_defaults(ide_workspace::FileDefaults::from_settings(&settings, Some(&root)));
        let scope = workspace::Scope::alone(root.clone(), root.join("cache"), settings);
        let file = scope.root.join("Main.java");
        let encoding = || {
            let plan = plan_compile_file(&scope, &documents, &[], &file, &CancellationToken::new(), &|_| {}).unwrap();
            let args = &plan.steps[0].args;
            args[args.iter().position(|arg| arg == "-encoding").unwrap() + 1].clone()
        };
        std::fs::write(&file, b"// \xd6\xd0\xce\xc4\nclass Main {}").unwrap();
        assert_eq!(encoding(), "GBK");
        std::fs::write(&file, "// 中文\nclass Main {}").unwrap();
        assert_eq!(encoding(), "UTF-8");
        let id = documents.open(&file).unwrap().id;
        documents.set_encoding(id, "windows-1252", true).unwrap();
        assert_eq!(encoding(), "windows-1252");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn single_file_plan_falls_back_to_project_structure_and_resolves_workspace_scope() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let plain = base.join("plain");
        let java_file = plain.join("src/Main.java");
        std::fs::create_dir_all(java_file.parent().unwrap()).unwrap();
        std::fs::write(&java_file, "class Main {}").unwrap();
        let detected = ide_workspace::roots::detect(&plain);
        let scope = workspace::Scope::alone(plain.clone(), base.join("cache"), Settings::default());
        let documents = ide_workspace::Documents::new(
            Arc::new(ide_core::NullSink),
            Box::new(|_, _| ide_core::LanguageId::plain_text()),
        );
        let plan =
            plan_compile_file(&scope, &documents, &detected, &java_file, &ide_core::CancellationToken::new(), &|_| {})
                .unwrap();
        assert_eq!(plan.system, compile::BuildSystem::Javac);
        assert_eq!(plan.title, "Compile Main.java");
        assert!(plan.steps[0].args.windows(2).any(|w| w == ["-encoding", "UTF-8"]));

        let txt = plain.join("notes.txt");
        std::fs::write(&txt, "hi").unwrap();
        assert!(
            plan_compile_file(&scope, &documents, &detected, &txt, &ide_core::CancellationToken::new(), &|_| {},)
                .is_err()
        );

        let host =
            Host::new(crate::HostConfig { local_data_dir: base.join("local"), ..crate::HostConfig::for_test(&base) });
        let member_a = base.join("member-a");
        let member_b = base.join("member-b");
        for m in [&member_a, &member_b] {
            std::fs::create_dir_all(m.join("src")).unwrap();
            std::fs::write(m.join("src/App.java"), "class App {}").unwrap();
        }
        let ws = base.join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        ide_workspace::workspace::Workspace::save(&ws, "WS", vec![member_a.clone(), member_b.clone()], true).unwrap();
        let project = host.open_project("win", &ws).unwrap();
        let scope = workspace::scope_for(&project, &member_b.join("src/App.java")).unwrap();
        assert_eq!(scope.root, member_b);
        host.close_project("win");
    }
}

#[cfg(test)]
mod maven_completion_tests {
    use super::*;
    use crate::ops::dependencies::hashed_key;
    use ide_build::maven::completion::PomCompletionKind;
    use ide_core::CancellationToken;
    use ide_workspace::dependencies::DependencyVersionSource;

    /// Cache answers the test plants before completing, so the op's Central
    /// lookups hit the session cache and the network is never reached.
    struct FakeSource(&'static str, Vec<&'static str>);
    impl DependencyVersionSource for FakeSource {
        fn id(&self) -> &'static str {
            self.0
        }
        fn cache_key(&self, package: &str) -> Option<String> {
            Some(hashed_key(self.0, package))
        }
        fn fetch(&self, _: &str, _: &CancellationToken) -> IdeResult<Vec<String>> {
            Ok(self.1.iter().map(|s| (*s).to_owned()).collect())
        }
    }

    const GROUPS: &str = "maven-central-groups";
    const ARTIFACTS: &str = "maven-central-artifacts-v2";
    const VERSIONS: &str = "maven-central-versions";

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn maven_private_settings_keep_coordinate_completion_local() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (root, repo) = (base.join("project"), base.join("repository"));
        std::fs::create_dir_all(root.join(".mvn")).unwrap();
        std::fs::create_dir_all(base.join("config")).unwrap();
        std::fs::write(
            base.join("config/settings.toml"),
            format!("[languages.java.maven]\nlocalRepository = \"{}\"\n", repo.to_string_lossy().replace('\\', "/")),
        )
        .unwrap();
        let local = repo.join("org/synthetic/local/3.0/local-3.0.jar");
        std::fs::create_dir_all(local.parent().unwrap()).unwrap();
        std::fs::write(&local, b"").unwrap();
        std::fs::write(root.join(".mvn/maven.config"), "--settings=.mvn/settings.xml\n").unwrap();
        std::fs::write(root.join(".mvn/settings.xml"), "<settings><mirrors><mirror><id>corp</id><mirrorOf>*</mirrorOf><url>https://example.invalid/</url></mirror></mirrors></settings>").unwrap();
        let text = "<project><dependencies><dependency><groupId>org.synthetic</groupId><artifactId>local</artifactId><version></version></dependency><dependency><artifactId>synthetic</artifactId></dependency><dependency><groupId>org.synthetic</groupId><artifactId></artifactId></dependency></dependencies></project>";
        let path = root.join("pom.xml");
        std::fs::write(&path, text).unwrap();
        let host =
            Host::new(crate::HostConfig { local_data_dir: base.join("local"), ..crate::HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        let token = CancellationToken::new();
        host.dependency_versions
            .versions(&FakeSource(GROUPS, vec!["org.synthetic.remote"]), "org.synthetic", &token)
            .unwrap();
        host.dependency_versions
            .versions(&FakeSource(ARTIFACTS, vec!["remote"]), "org.synthetic\u{1}", &token)
            .unwrap();
        host.dependency_versions.versions(&FakeSource(VERSIONS, vec!["9.9"]), "org.synthetic:local", &token).unwrap();
        host.dependency_versions
            .versions(
                &FakeSource("maven-central-artifacts-by-name", vec!["org.synthetic\tremote\t9.9"]),
                "synthetic",
                &token,
            )
            .unwrap();
        let at = |needle: &str| (text.find(needle).unwrap() + needle.len()) as u32;
        for (request, needle, forbidden) in [
            (530, "<groupId>org.synthetic", "org.synthetic.remote"),
            (531, "<artifactId>", "remote"),
            (532, "<version>", "9.9"),
            (533, "<artifactId>synthetic", "remote"),
        ] {
            let result = maven_dependency_completion(&host, "main", info.id, at(needle), RequestId(request))
                .await
                .unwrap()
                .unwrap();
            assert!(!result.options.iter().any(|option| option.label == forbidden));
            if request == 532 {
                assert!(result.options.iter().any(|option| option.label == "3.0"));
            }
        }
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn completes_dependency_coordinates_from_the_local_repository_then_central() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (root, repo) = (base.join("project"), base.join("repository"));
        std::fs::create_dir_all(&root).unwrap();
        // Settings › Maven's local repository points at the fixture, so the
        // test machine's own ~/.m2 is never read.
        std::fs::create_dir_all(base.join("config")).unwrap();
        std::fs::write(
            base.join("config/settings.toml"),
            format!("[languages.java.maven]\nlocalRepository = \"{}\"\n", repo.to_string_lossy().replace('\\', "/")),
        )
        .unwrap();
        for file in [
            "org/apache/maven/maven-core/4.0.0-rc-5/maven-core-4.0.0-rc-5.jar",
            "org/example/lib/2.0/lib-2.0.jar",
            "org/lib/1.0/lib-1.0.jar",
        ] {
            let path = repo.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, b"").unwrap();
        }
        let text = "<project>\n  <dependencies>\n    <dependency>\n      <groupId>org</groupId>\n      <artifactId>lib</artifactId>\n      <version>1.0</version>\n    </dependency>\n    <dependency>\n      <groupId>org.example</groupId>\n      <artifactId></artifactId>\n    </dependency>\n    <dependency>\n      <groupId>org.example</groupId>\n      <artifactId>lib</artifactId>\n      <version></version>\n    </dependency>\n  </dependencies>\n</project>\n";
        let path = root.join("pom.xml");
        std::fs::write(&path, text).unwrap();

        let host =
            Host::new(crate::HostConfig { local_data_dir: base.join("local"), ..crate::HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();

        let token = CancellationToken::new();
        host.dependency_versions.versions(&FakeSource(GROUPS, vec!["org.zzz"]), "org", &token).unwrap();
        host.dependency_versions.versions(&FakeSource(ARTIFACTS, vec!["api"]), "org.example\u{1}", &token).unwrap();
        host.dependency_versions.versions(&FakeSource(VERSIONS, vec!["9.9"]), "org.example:lib", &token).unwrap();

        let at = |needle: &str| (text.find(needle).unwrap() + needle.len()) as u32;
        let next = std::sync::atomic::AtomicU32::new(500);
        let complete = |offset: u32| {
            maven_dependency_completion(
                &host,
                "main",
                info.id,
                offset,
                RequestId(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)),
            )
        };
        fn labels(c: &PomCompletion) -> Vec<&str> {
            c.options.iter().map(|o| o.label.as_str()).collect()
        }

        let group =
            complete(text.find("<groupId>org").unwrap() as u32 + "<groupId>org".len() as u32).await.unwrap().unwrap();
        assert_eq!(group.kind, PomCompletionKind::GroupId);
        // The installed groups first, Central's cached suggestions behind them.
        assert_eq!(labels(&group), ["org", "org.apache.maven", "org.example", "org.zzz"]);
        // Nothing outside a dependency's coordinates.
        let outside = complete(at("<dependencies>")).await;
        assert!(matches!(outside, Ok(None)), "{outside:?}");

        let empty_artifact = text.find("<artifactId></artifactId>").unwrap() as u32 + "<artifactId>".len() as u32;
        let artifact = complete(empty_artifact).await;
        let artifact = match artifact {
            Ok(Some(a)) => a,
            other => panic!("artifact completion: {other:?}"),
        };
        assert_eq!(artifact.kind, PomCompletionKind::ArtifactId);
        let installed = artifact.options.first().unwrap();
        assert_eq!((installed.label.as_str(), installed.detail.as_deref()), ("lib", Some("2.0")));
        assert_eq!(labels(&artifact), ["lib", "api"]);

        let empty_version = text.find("<version></version>").unwrap() as u32 + "<version>".len() as u32;
        let version = complete(empty_version).await.unwrap().unwrap();
        assert_eq!(version.kind, PomCompletionKind::Version);
        assert_eq!(labels(&version), ["2.0", "9.9"]);
        host.close_project("main");
    }

    #[test]
    fn gradle_exclusive_coordinate_lookup_does_not_ask_public_sources() {
        use ide_workspace::dependencies::gradle::{CompletionKind, CompletionTarget, repository_set};
        let repositories = repository_set(
            "",
            r#"
repositories {
    google()
    mavenCentral()
    exclusiveContent {
        forRepository { maven { url = uri("https://packages.invalid/maven") } }
        filter { includeGroup("com.synthetic.private") }
    }
    exclusiveContent {
        forRepository { google() }
        filter { includeGroup("com.synthetic.googleonly") }
    }
}
"#,
        );
        let cancel = CancellationToken::new();
        for (kind, typed, group, expected) in [
            (CompletionKind::Group, "com.synthetic.priv", None, vec![]),
            (CompletionKind::Module, "com.synthetic.priv", None, vec![]),
            (CompletionKind::Module, "com.synthetic.private:fi", Some("com.synthetic.private"), vec![]),
            (CompletionKind::Name, "fi", Some("com.synthetic.private"), vec![]),
            (
                CompletionKind::Name,
                "fi",
                Some("com.synthetic.public"),
                vec!["google-maven-artifacts", "maven-central-artifacts-v2"],
            ),
            (
                CompletionKind::Module,
                "com.synthetic.googleonly:fi",
                Some("com.synthetic.googleonly"),
                vec!["google-maven-artifacts"],
            ),
        ] {
            let target =
                CompletionTarget { from: 0, to: 0, typed: typed.into(), kind, group: group.map(str::to_owned) };
            let mut calls = Vec::new();
            let _ = remote_catalog_options_with(&target, &repositories, &cancel, |source, _| {
                calls.push(source.id());
                Ok(Vec::new())
            });
            assert_eq!(calls, expected, "{target:?}");
        }
        // A public group-prefix response can itself contain an exclusive group;
        // never turn that into a second artifact query. Prefix here deliberately
        // doesn't overlap the private literal. The returned value is synthetic.
        let target =
            CompletionTarget { from: 0, to: 0, typed: "org.public".into(), kind: CompletionKind::Module, group: None };
        let mut calls = Vec::new();
        let result = remote_catalog_options_with(&target, &repositories, &cancel, |source, _| {
            calls.push(source.id());
            Ok(vec!["com.synthetic.private".into()])
        });
        assert!(result.is_empty());
        assert_eq!(calls, ["google-maven-groups", "maven-central-groups"]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn gradle_exclusive_coordinate_completion_keeps_private_prefixes_local() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (root, repo) = (base.join("project"), base.join("repository"));
        std::fs::create_dir_all(root.join("gradle")).unwrap();
        std::fs::create_dir_all(base.join("config")).unwrap();
        std::fs::write(
            base.join("config/settings.toml"),
            format!(
                "[languages.java.maven]\nlocalRepository = \"{}\"\n[languages.java.gradle]\nuserHome = \"{}\"\n",
                repo.to_string_lossy().replace('\\', "/"),
                base.join("gradle-home").to_string_lossy().replace('\\', "/")
            ),
        )
        .unwrap();
        let jar = repo.join("com/synthetic/private/local/1.0/local-1.0.jar");
        std::fs::create_dir_all(jar.parent().unwrap()).unwrap();
        std::fs::write(&jar, b"").unwrap();
        std::fs::write(
            root.join("settings.gradle.kts"),
            r#"
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
        exclusiveContent {
            forRepository { maven { url = uri("https://packages.invalid/maven") } }
            filter { includeGroup("com.synthetic.private") }
        }
    }
}
"#,
        )
        .unwrap();
        let text = r#"[libraries]
private = { group = "com.synthetic.private", name = "local", version = "1.0" }
privateModule = { module = "com.synthetic.private:local", version = "1.0" }
privatePrefix = { module = "com.synthetic.priv", version = "1.0" }
public = { group = "com.synthetic.public", name = "public", version = "1.0" }
"#;
        let path = root.join("gradle/libs.versions.toml");
        std::fs::write(&path, text).unwrap();
        let host =
            Host::new(crate::HostConfig { local_data_dir: base.join("local"), ..crate::HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();
        let token = CancellationToken::new();
        const GOOGLE_GROUPS: &str = "google-maven-groups";
        const GOOGLE_ARTIFACTS: &str = "google-maven-artifacts";
        // Every route the old implementation reaches is preseeded with
        // synthetic metadata. Neither baseline nor fixed test uses a remote.
        for (source, key, values) in [
            (GOOGLE_GROUPS, "groups", vec!["com.synthetic.private", "com.synthetic.public"]),
            (GOOGLE_ARTIFACTS, "com.synthetic.private", vec!["local-google"]),
            (GOOGLE_ARTIFACTS, "com.synthetic.public", vec!["public-google"]),
            (GROUPS, "com.synthetic.priv", vec!["com.synthetic.private", "com.synthetic.private.remote"]),
            (ARTIFACTS, "com.synthetic.private\u{1}lo", vec!["local-central"]),
            (ARTIFACTS, "com.synthetic.private\u{1}", vec!["local-central"]),
            (ARTIFACTS, "com.synthetic.private.remote\u{1}", vec!["remote-central"]),
            (ARTIFACTS, "com.synthetic.public\u{1}pub", vec!["public-central"]),
        ] {
            host.dependency_versions.versions(&FakeSource(source, values), key, &token).unwrap();
        }
        let at = |needle: &str| (text.find(needle).unwrap() + needle.len()) as u32;
        let labels = |c: PomCompletion| c.options.into_iter().map(|o| o.label).collect::<Vec<_>>();
        let complete =
            |offset, request| maven_dependency_completion(&host, "main", info.id, offset, RequestId(request));

        let public = labels(complete(at("name = \"pub"), 620).await.unwrap().unwrap());
        assert!(public.iter().any(|s| s == "public-google"));
        assert!(public.iter().any(|s| s == "public-central"));
        let name = labels(complete(at("name = \"lo"), 621).await.unwrap().unwrap());
        assert!(name.iter().any(|s| s == "local"), "{name:?}");
        assert!(!name.iter().any(|s| s == "local-central" || s == "local-google"), "{name:?}");
        let module = labels(complete(at("module = \"com.synthetic.private:lo"), 622).await.unwrap().unwrap());
        assert!(module.iter().any(|s| s == "com.synthetic.private:local"), "{module:?}");
        assert!(!module.iter().any(|s| s.contains("-central") || s.contains("-google")), "{module:?}");
        let group = labels(complete(at("group = \"com.synthetic.priv"), 623).await.unwrap().unwrap());
        assert!(group.iter().any(|s| s == "com.synthetic.private"), "{group:?}");
        assert!(!group.iter().any(|s| s == "com.synthetic.private.remote"), "{group:?}");
        let prefix = labels(complete(at("module = \"com.synthetic.priv"), 624).await.unwrap().unwrap());
        // Partial module text is a private-group prefix even before ":" exists.
        assert!(!prefix.iter().any(|s| s.contains("-central") || s.contains("-google")), "{prefix:?}");
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn completes_catalog_coordinates_from_google_maven_local_repo_and_cache() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (root, repo) = (base.join("project"), base.join("repository"));
        std::fs::create_dir_all(root.join("gradle")).unwrap();
        std::fs::create_dir_all(base.join("config")).unwrap();
        std::fs::write(
            base.join("config/settings.toml"),
            format!("[languages.java.maven]\nlocalRepository = \"{}\"\n", repo.to_string_lossy().replace('\\', "/")),
        )
        .unwrap();
        let jar = repo.join("org/example/lib/2.0/lib-2.0.jar");
        std::fs::create_dir_all(jar.parent().unwrap()).unwrap();
        std::fs::write(&jar, b"").unwrap();
        let text = "[libraries]\nlib = { group = \"androidx.activity\", name = \"activity\", version = \"1.0\" }\nmod = { module = \"org.example:lib\", version = \"1.0\" }\n";
        let path = root.join("gradle/libs.versions.toml");
        std::fs::write(&path, text).unwrap();
        let host =
            Host::new(crate::HostConfig { local_data_dir: base.join("local"), ..crate::HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();

        let token = CancellationToken::new();
        const GOOGLE_GROUPS: &str = "google-maven-groups";
        const GOOGLE_ARTIFACTS: &str = "google-maven-artifacts";
        host.dependency_versions
            .versions(
                &FakeSource(GOOGLE_GROUPS, vec!["androidx.activity", "com.android.tools.build"]),
                "groups",
                &token,
            )
            .unwrap();
        host.dependency_versions
            .versions(&FakeSource(GOOGLE_ARTIFACTS, vec!["activity", "activity-compose"]), "androidx.activity", &token)
            .unwrap();
        host.dependency_versions.versions(&FakeSource(GOOGLE_ARTIFACTS, vec!["lib"]), "org.example", &token).unwrap();
        host.dependency_versions
            .versions(&FakeSource(GROUPS, vec!["androidx.activity"]), "androidx.activ", &token)
            .unwrap();
        host.dependency_versions
            .versions(&FakeSource(ARTIFACTS, vec!["activity-compose"]), "androidx.activity\u{1}act", &token)
            .unwrap();
        host.dependency_versions.versions(&FakeSource(ARTIFACTS, vec!["lib"]), "org.example\u{1}li", &token).unwrap();

        let next = std::sync::atomic::AtomicU32::new(600);
        let complete = |offset: u32| {
            maven_dependency_completion(
                &host,
                "main",
                info.id,
                offset,
                RequestId(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)),
            )
        };
        fn labels(c: &PomCompletion) -> Vec<&str> {
            c.options.iter().map(|o| o.label.as_str()).collect()
        }

        let group_offset = (text.find("androidx.activ").unwrap() + "androidx.activ".len()) as u32;
        let group = complete(group_offset).await.unwrap().unwrap();
        assert_eq!(group.kind, PomCompletionKind::GroupId);
        assert!(labels(&group).contains(&"androidx.activity"), "{:?}", labels(&group));

        let name_offset = (text.find("name = \"activity\"").unwrap() + "name = \"act".len()) as u32;
        let name = complete(name_offset).await.unwrap().unwrap();
        assert_eq!(name.kind, PomCompletionKind::ArtifactId);
        assert!(labels(&name).contains(&"activity"), "{:?}", labels(&name));
        assert!(labels(&name).contains(&"activity-compose"), "{:?}", labels(&name));
        assert_eq!(
            name.options.iter().find(|o| o.label == "activity").unwrap().detail.as_deref(),
            Some("androidx.activity")
        );

        let module_offset = (text.find("org.example:li").unwrap() + "org.example:li".len()) as u32;
        let module = complete(module_offset).await.unwrap().unwrap();
        assert!(labels(&module).contains(&"org.example:lib"), "{:?}", labels(&module));
        assert!(complete(0).await.unwrap().is_none());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn completes_pom_artifact_id_without_group_id_and_marks_managed_coordinates() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (root, repo) = (base.join("project"), base.join("repository"));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(base.join("config")).unwrap();
        std::fs::write(
            base.join("config/settings.toml"),
            format!("[languages.java.maven]\nlocalRepository = \"{}\"\n", repo.to_string_lossy().replace('\\', "/")),
        )
        .unwrap();
        for rel in [
            "org/projectlombok/lombok/1.18.36/lombok-1.18.36.jar",
            "org/springframework/boot/spring-boot-starter-web/3.2.5/spring-boot-starter-web-3.2.5.jar",
        ] {
            let file = repo.join(rel);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, b"").unwrap();
        }
        let text = r#"<project>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-web</artifactId>
        <version>3.2.5</version>
      </dependency>
      <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-redis</artifactId>
        <version>3.2.5</version>
      </dependency>
      <dependency>
        <artifactId>spring-boot-starter-w</artifactId>
      </dependency>
    </dependencies>
  </dependencyManagement>
  <dependencies>
    <dependency>
      <groupId></groupId>
      <artifactId>lom</artifactId>
    </dependency>
    <dependency>
      <artifactId>spring-boot-starter-</artifactId>
    </dependency>
  </dependencies>
</project>"#;
        let path = root.join("pom.xml");
        std::fs::write(&path, text).unwrap();
        let host =
            Host::new(crate::HostConfig { local_data_dir: base.join("local"), ..crate::HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let info = project.documents.open(&path).unwrap();

        let token = CancellationToken::new();
        const ARTIFACTS_BY_NAME: &str = "maven-central-artifacts-by-name";
        host.dependency_versions
            .versions(
                &FakeSource(
                    ARTIFACTS_BY_NAME,
                    vec!["org.projectlombok\tlombok\t1.18.38", "org.openrewrite.tools\tlombok\t1.18.37"],
                ),
                "lom",
                &token,
            )
            .unwrap();
        host.dependency_versions
            .versions(
                &FakeSource(ARTIFACTS_BY_NAME, vec!["org.springframework.boot\tspring-boot-starter-web\t3.5.3"]),
                "spring-boot-starter-",
                &token,
            )
            .unwrap();
        host.dependency_versions
            .versions(
                &FakeSource(ARTIFACTS_BY_NAME, vec!["org.springframework.boot\tspring-boot-starter-web\t3.5.3"]),
                "spring-boot-starter-w",
                &token,
            )
            .unwrap();

        let next = std::sync::atomic::AtomicU32::new(700);
        let complete = |offset: u32| {
            maven_dependency_completion(
                &host,
                "main",
                info.id,
                offset,
                RequestId(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)),
            )
        };

        // 1. Groupless `<artifactId>lom` returns local + remote across distinct groups without collapsing same label.
        let lom_offset = (text.find("<artifactId>lom").unwrap() + "<artifactId>lom".len()) as u32;
        let lom = complete(lom_offset).await.unwrap().unwrap();
        assert_eq!(lom.kind, PomCompletionKind::ArtifactId);
        let lom_summary: Vec<(&str, Option<&str>, Option<&str>, bool)> = lom
            .options
            .iter()
            .map(|o| (o.label.as_str(), o.group_id.as_deref(), o.version.as_deref(), o.managed))
            .collect();
        assert_eq!(
            lom_summary,
            vec![
                ("lombok", Some("org.projectlombok"), Some("1.18.36"), false),
                ("lombok", Some("org.openrewrite.tools"), Some("1.18.37"), false),
            ]
        );

        // 2. Managed entries in `<dependencyManagement>` surface even if not downloaded locally, and carry `managed = true`.
        let sb_needle = "<artifactId>spring-boot-starter-</artifactId>";
        let sb_offset = (text.find(sb_needle).unwrap() + "<artifactId>spring-boot-starter-".len()) as u32;
        let sb = complete(sb_offset).await.unwrap().unwrap();
        let sb_summary: Vec<(&str, Option<&str>, Option<&str>, bool)> = sb
            .options
            .iter()
            .map(|o| (o.label.as_str(), o.group_id.as_deref(), o.version.as_deref(), o.managed))
            .collect();
        assert_eq!(
            sb_summary,
            vec![
                ("spring-boot-starter-redis", Some("org.springframework.boot"), Some("3.2.5"), true),
                ("spring-boot-starter-web", Some("org.springframework.boot"), Some("3.2.5"), true),
            ]
        );

        // 3. Inside `<dependencyManagement>` itself, `managed` stays `false` so `<version>` can be filled.
        let mgmt_needle = "<artifactId>spring-boot-starter-w</artifactId>";
        let mgmt_offset = (text.find(mgmt_needle).unwrap() + "<artifactId>spring-boot-starter-w".len()) as u32;
        let mgmt = complete(mgmt_offset).await.unwrap().unwrap();
        assert_eq!(mgmt.options.len(), 1);
        assert_eq!(mgmt.options[0].label, "spring-boot-starter-web");
        assert!(!mgmt.options[0].managed);

        // 4. Real parent POM + imported BOM + same-POM `${...}` own-vs-BOM override + versionless + unresolved classifier/type.
        let bom_path = repo.join("com/acme/acme-bom/1.0/acme-bom-1.0.pom");
        std::fs::create_dir_all(bom_path.parent().unwrap()).unwrap();
        std::fs::write(
            &bom_path,
            r#"<project>
  <groupId>com.acme</groupId><artifactId>acme-bom</artifactId><version>1.0</version><packaging>pom</packaging>
  <dependencyManagement><dependencies>
    <dependency><groupId>com.acme</groupId><artifactId>acme-bom-lib</artifactId><version>1.5.0</version></dependency>
    <dependency><groupId>com.acme</groupId><artifactId>acme-bom-override</artifactId><version>1.0.0</version></dependency>
    <dependency><groupId>com.acme</groupId><artifactId>acme-native</artifactId><version>4.1.0</version><classifier>${os.detected.classifier}</classifier></dependency>
  </dependencies></dependencyManagement>
</project>"#,
        )
        .unwrap();
        std::fs::write(
            root.join("parent.xml"),
            r#"<project>
  <groupId>com.acme</groupId><artifactId>acme-parent</artifactId><version>1.0</version><packaging>pom</packaging>
  <dependencyManagement><dependencies>
    <dependency><groupId>com.acme</groupId><artifactId>acme-bom</artifactId><version>1.0</version><type>pom</type><scope>import</scope></dependency>
    <dependency><groupId>com.acme</groupId><artifactId>acme-core</artifactId><version>1.0.0</version></dependency>
  </dependencies></dependencyManagement>
</project>"#,
        )
        .unwrap();
        let child_dir = root.join("child");
        std::fs::create_dir_all(&child_dir).unwrap();
        let child_text = r#"<project>
  <parent><groupId>com.acme</groupId><artifactId>acme-parent</artifactId><version>1.0</version><relativePath>../parent.xml</relativePath></parent>
  <artifactId>acme-child</artifactId>
  <dependencyManagement><dependencies>
    <dependency><groupId>${project.groupId}</groupId><artifactId>acme-core</artifactId><version>2.0.0</version></dependency>
    <dependency><groupId>${project.groupId}</groupId><artifactId>acme-bom-override</artifactId><version>3.0.0</version></dependency>
    <dependency><groupId>com.acme</groupId><artifactId>acme-bom</artifactId><version>1.0</version><type>pom</type><scope>import</scope></dependency>
    <dependency><groupId>com.acme</groupId><artifactId>acme-scope-only</artifactId><scope>test</scope></dependency>
    <dependency><groupId>com.acme</groupId><artifactId>acme-core</artifactId><version>0.1.0</version><type>${custom.type}</type></dependency>
  </dependencies></dependencyManagement>
  <dependencies>
    <dependency><artifactId>acme-</artifactId></dependency>
  </dependencies>
</project>"#;
        let child_pom = child_dir.join("pom.xml");
        std::fs::write(&child_pom, child_text).unwrap();
        let child_info = project.documents.open(&child_pom).unwrap();
        host.dependency_versions
            .versions(&FakeSource(ARTIFACTS_BY_NAME, vec!["com.acme\tacme-remote\t9.0"]), "acme-", &token)
            .unwrap();
        let child_offset =
            (child_text.find("<artifactId>acme-</artifactId>").unwrap() + "<artifactId>acme-".len()) as u32;
        let child_res = maven_dependency_completion(
            &host,
            "main",
            child_info.id,
            child_offset,
            RequestId(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)),
        )
        .await
        .unwrap()
        .unwrap();
        let child_summary: Vec<(&str, Option<&str>, Option<&str>, bool)> = child_res
            .options
            .iter()
            .map(|o| (o.label.as_str(), o.group_id.as_deref(), o.version.as_deref(), o.managed))
            .collect();
        // `acme-native` (unresolved `<classifier>`) is omitted, `acme-core` stays 2.0.0 (not overwritten
        // by unresolved `<type>` entry), and child's `${project.groupId}:acme-bom-override:3.0.0` beats
        // same-POM imported BOM's `1.0.0`.
        assert_eq!(
            child_summary,
            vec![
                ("acme-bom-lib", Some("com.acme"), Some("1.5.0"), true),
                ("acme-bom-override", Some("com.acme"), Some("3.0.0"), true),
                ("acme-core", Some("com.acme"), Some("2.0.0"), true),
                ("acme-scope-only", Some("com.acme"), None, false),
                ("acme-bom", Some("com.acme"), Some("1.0"), false),
                ("acme-remote", Some("com.acme"), Some("9.0"), false),
            ]
        );
        host.close_project("main");
    }
}

ide_command::domain!(
    build:
    android_modules,
    android_sdk_status,
    build_compile_file,
    build_dotnet_command,
    build_dotnet_ef,
    build_dotnet_format,
    build_dotnet_publish,
    build_dotnet_t4,
    build_model,
    build_run,
    build_sync,
    build_unreal_clean,
    cmake_cache,
    cmake_profiles,
    cmake_reset_cache,
    gradle_dependencies,
    gradle_link_projects,
    gradle_published_catalog,
    gradle_unlink_projects,
    maven_dependency_completion,
    maven_dependency_declaration,
    maven_duplicate_dependencies,
    maven_download_artifact,
    maven_edit_starters,
    maven_exclude_dependency,
    maven_generate_wrapper,
    maven_goto_declaration,
    maven_local_repository,
    maven_managed_declarations,
    maven_pom_model_problems,
    maven_property_usages,
    maven_spring_starters,
    maven_undefined_properties,
    maven_user_settings_file,
    sbt_link_projects,
    sbt_sync,
    sbt_unlink_projects,
    toolchain_check,
    toolchains_detect,
);

#[cfg(test)]
mod maven_installation_root_tests {
    use super::maven_installation_root;

    #[test]
    fn reduces_bin_and_mvn_paths_to_the_installation_root() {
        assert_eq!(maven_installation_root("/opt/maven-3.9"), std::path::PathBuf::from("/opt/maven-3.9"));
        assert_eq!(maven_installation_root("/opt/maven-3.9/bin"), std::path::PathBuf::from("/opt/maven-3.9"));
        assert_eq!(maven_installation_root("/opt/maven-3.9/bin/mvn"), std::path::PathBuf::from("/opt/maven-3.9"));
        assert_eq!(
            maven_installation_root("C:\\tools\\maven\\bin\\mvn.cmd"),
            std::path::PathBuf::from("C:\\tools\\maven")
        );
        assert_eq!(maven_installation_root("  /opt/maven-3.9/  "), std::path::PathBuf::from("/opt/maven-3.9"));
    }
}

#[cfg(test)]
mod cmake_reset_tests {
    use super::reset_cmake_cache;

    #[test]
    fn resetting_deletes_the_cache_and_returns_its_build_type() {
        let dir = tempfile::tempdir().unwrap();
        let build = dir.path();
        std::fs::write(build.join("CMakeCache.txt"), "CMAKE_BUILD_TYPE:STRING=Release\nFOO:BOOL=ON\n").unwrap();
        std::fs::create_dir_all(build.join("CMakeFiles/app.dir")).unwrap();
        std::fs::write(build.join("CMakeFiles/app.dir/main.o"), b"o").unwrap();
        std::fs::write(build.join("app"), b"bin").unwrap();
        assert_eq!(reset_cmake_cache(build).unwrap(), "Release");
        assert!(!build.join("CMakeCache.txt").exists());
        assert!(!build.join("CMakeFiles").exists());
        assert!(build.join("app").exists(), "other build output stays");
        // Nothing left to delete: not an error, and no build type.
        assert_eq!(reset_cmake_cache(build).unwrap(), "");
        assert_eq!(reset_cmake_cache(&build.join("never-configured")).unwrap(), "");
    }
}

#[cfg(test)]
mod structure_encoding_tests {
    use super::*;

    /// Run, debug and HotSwap of a project without Maven or Gradle compile it the way Build
    /// Project does, then run from its output folder.
    #[test]
    fn a_launch_of_a_project_without_a_build_tool_compiles_its_project_structure() {
        if ide_sdk::java::installed_jdks().is_empty() {
            eprintln!("skipped: no JDK installed");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        let source = root.join("src/com/a/Greeter.java");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, "package com.a;\npublic class Greeter { public String hi() { return \"hi\"; } }\n")
            .unwrap();
        let detected = ide_workspace::roots::detect(&root);
        let mut settings = Settings::default();
        settings.project_structure.source_roots = vec!["src".into()];
        let (cache, data) = (tmp.path().join("cache"), tmp.path().join("data"));
        let service = ide_build::jbuild::JavaBuildService::default();
        let cancel = CancellationToken::new();
        let build = |kind| {
            structure_launch_build(&root, &settings, &detected, &cache, &data, &service, false, kind, &cancel, &|_| {})
                .expect("the project's Java sources are built")
                .unwrap()
        };
        let built = build(BuildKind::Build);
        assert_eq!(built.failure, None);
        let out = root.join("out/production/app");
        assert_eq!(built.class_dirs, std::slice::from_ref(&out));
        assert!(out.join("com/a/Greeter.class").is_file());

        std::fs::write(&source, "package com.a;\npublic class Greeter { public String hi() { return 1; } }\n").unwrap();
        let failed = build(BuildKind::Build);
        assert!(failed.failure.as_deref().is_some_and(|f| f.contains("Greeter.java")), "{:?}", failed.failure);
    }

    #[test]
    fn a_project_structure_build_compiles_in_the_project_encoding() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let src = root.join("src");
        std::fs::create_dir_all(src.join("legacy")).unwrap();
        let encoding = |settings: &Settings| structure_javac_encoding(root, settings, [&src].into_iter());
        let mut settings = Settings::default();
        assert_eq!(encoding(&settings), "UTF-8");
        settings.editor.encodings.project = "GBK".into();
        assert_eq!(encoding(&settings), "GBK");
        settings.editor.encodings.project = "windows-1252".into();
        assert_eq!(encoding(&settings), "windows-1252");
    }

    /// As IntelliJ's JPS: the module compiles in the first encoding mapped to a folder holding
    /// or inside its source roots, or to one of its `.java` files; other mappings don't count.
    #[test]
    fn a_project_structure_build_compiles_in_the_encoding_mapped_to_its_sources() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let src = root.join("src");
        std::fs::create_dir_all(src.join("legacy")).unwrap();
        std::fs::create_dir_all(root.join("docs")).unwrap();
        let encoding = |settings: &Settings| structure_javac_encoding(root, settings, [&src].into_iter());
        let mut settings = Settings::default();
        let mappings = &mut settings.editor.encodings.mappings;
        mappings.insert("docs".into(), "big5".into());
        mappings.insert("src/notes.txt".into(), "big5".into());
        mappings.insert("Outside.java".into(), "big5".into());
        assert_eq!(encoding(&settings), "UTF-8");

        settings.editor.encodings.mappings.insert("src/legacy/Old.java".into(), "gbk".into());
        assert_eq!(encoding(&settings), "GBK");
        settings.editor.encodings.mappings.insert("src/legacy".into(), "gb18030".into());
        assert_eq!(encoding(&settings), "gb18030");
        settings.editor.encodings.mappings.insert("src".into(), "windows-1252".into());
        assert_eq!(encoding(&settings), "windows-1252");
        let mut above = Settings::default();
        above.editor.encodings.mappings.insert("docs".into(), "big5".into());
        assert_eq!(structure_javac_encoding(root, &above, [&root.join("docs/src")].into_iter()), "Big5");
    }

    /// #11792: a GBK source the user set to GBK in a UTF-8 project builds.
    #[test]
    fn a_project_structure_build_reads_a_source_mapped_to_gbk() {
        if ide_sdk::java::installed_jdks().is_empty() {
            eprintln!("skipped: no JDK installed");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        let source = root.join("src/com/a/Greeter.java");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        let text = "package com.a;\n// \u{4e2d}\u{6587}\npublic class Greeter { String hi = \"\u{4f60}\u{597d}\"; }\n";
        let (gbk, _, _) = encoding_rs::GBK.encode(text);
        std::fs::write(&source, &gbk).unwrap();
        let detected = ide_workspace::roots::detect(&root);
        let mut settings = Settings::default();
        settings.project_structure.source_roots = vec!["src".into()];
        let (cache, data) = (tmp.path().join("cache"), tmp.path().join("data"));
        let service = ide_build::jbuild::JavaBuildService::default();
        let cancel = CancellationToken::new();
        let build = |settings: &Settings| {
            structure_launch_build(
                &root,
                settings,
                &detected,
                &cache,
                &data,
                &service,
                false,
                BuildKind::Rebuild,
                &cancel,
                &|_| {},
            )
            .expect("the project's Java sources are built")
            .unwrap()
        };
        assert!(build(&settings).failure.is_some(), "UTF-8 cannot read the GBK source");
        settings.editor.encodings.mappings.insert("src/com/a/Greeter.java".into(), "gbk".into());
        assert_eq!(build(&settings).failure, None);
        assert!(root.join("out/production/app/com/a/Greeter.class").is_file());
    }

    #[test]
    fn jbuild_fallback_encoding_uses_path_mapping_then_project_encoding() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let legacy_src = root.join("legacy/src/main/java");
        let modern_src = root.join("modern/src/main/java");
        std::fs::create_dir_all(&legacy_src).unwrap();
        std::fs::create_dir_all(&modern_src).unwrap();

        let mut settings = Settings::default();
        settings.editor.encodings.global = "big5".into();
        assert_eq!(crate::ops::java::javac_encoding_for(root, &settings, &modern_src), "UTF-8");

        settings.editor.encodings.project = "gbk".into();
        assert_eq!(crate::ops::java::javac_encoding_for(root, &settings, &modern_src), "GBK");
        // Paths outside `root` still use project encoding, not the outside-project global fallback.
        assert_eq!(crate::ops::java::javac_encoding_for(root, &settings, Path::new("/elsewhere/src")), "GBK");

        settings.editor.encodings.mappings.insert("legacy".into(), "gb18030".into());
        assert_eq!(crate::ops::java::javac_encoding_for(root, &settings, &legacy_src), "gb18030");
        assert_eq!(crate::ops::java::javac_encoding_for(root, &settings, &modern_src), "GBK");

        settings.editor.encodings.mappings.insert("legacy/src/main/java".into(), "utf-16le".into());
        assert_eq!(crate::ops::java::javac_encoding_for(root, &settings, &legacy_src), "UTF-16");
    }
}

#[cfg(test)]
mod maven_duplicate_dependencies_tests {
    use super::maven_duplicate_dependencies;
    use crate::ops::doc::doc_open;
    use crate::{Host, HostConfig};
    use ide_core::{Pos, Range, RequestId, TextEdit};

    #[tokio::test]
    async fn reads_unsaved_open_document_edits_and_inherits_parent_properties() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("host");
        let root = tmp.path().join("repo");
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::write(
            root.join("pom.xml"),
            r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <groupId>com.acme</groupId>
  <artifactId>parent</artifactId>
  <version>1.0.0</version>
  <packaging>pom</packaging>
  <properties>
    <shared.group>org.acme.shared</shared.group>
  </properties>
</project>"#,
        )
        .unwrap();
        let child_path = root.join("app/pom.xml");
        let clean_child = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <parent>
    <groupId>com.acme</groupId>
    <artifactId>parent</artifactId>
    <version>1.0.0</version>
  </parent>
  <artifactId>app</artifactId>
  <dependencies>
    <dependency>
      <groupId>${shared.group}</groupId>
      <artifactId>core</artifactId>
    </dependency>
  </dependencies>
</project>"#;
        std::fs::write(&child_path, clean_child).unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();

        // Clean POM on disk has no duplicates.
        let initial = maven_duplicate_dependencies(&host, "main", "app/pom.xml".into(), RequestId(1)).await.unwrap();
        assert!(initial.is_empty());

        // Open the child POM and insert a duplicate resolved through the parent's `<properties>` without saving.
        let opened = doc_open(&host, "main", child_path.clone()).await.unwrap();
        let insert_line = 12; // right before `  </dependencies>`
        project
            .documents
            .apply_edits(
                opened.id,
                &[TextEdit {
                    range: Range::new(Pos::new(insert_line, 0), Pos::new(insert_line, 0)),
                    new_text: "    <dependency>\n      <groupId>org.acme.shared</groupId>\n      <artifactId>core</artifactId>\n    </dependency>\n".into(),
                }],
            )
            .unwrap();

        let dups = maven_duplicate_dependencies(&host, "main", "app/pom.xml".into(), RequestId(2)).await.unwrap();
        assert_eq!(dups.len(), 2);
        assert_eq!(dups[0].coordinate, "org.acme.shared:core");
        assert_eq!(dups[0].other_lines, vec![13]);
        assert_eq!(dups[1].coordinate, "org.acme.shared:core");
        assert_eq!(dups[1].other_lines, vec![9]);
    }
}

#[cfg(test)]
mod effective_pom_refresh_tests {
    use super::effective_pom_open_documents;
    use ide_workspace::Documents;
    use std::sync::Arc;

    #[test]
    fn selects_only_open_effective_pom_buffers() {
        let documents = Documents::new(Arc::new(|_| {}), Box::new(|_, _| ide_core::LanguageId::new("xml")));
        let uri = "effective-pom:7b22706f6d223a226170702f706f6d2e786d6c227d/effective-pom.xml".to_owned();
        let pom = documents
            .open_virtual(&uri, ide_core::LanguageId::new("xml"), "<project/>", "utf-8", false, false)
            .unwrap()
            .id;
        documents
            .open_virtual(
                "jdt://contents/lib.jar/p/X.class",
                ide_core::LanguageId::new("xml"),
                "<other/>",
                "utf-8",
                false,
                false,
            )
            .unwrap();
        assert_eq!(effective_pom_open_documents(&documents), vec![(pom, uri)]);
        documents.close(pom);
        assert!(effective_pom_open_documents(&documents).is_empty());
    }
}

#[cfg(test)]
mod maven_download_artifact_tests {
    use super::*;
    use crate::HostConfig;
    use crate::ops::project::set_settings;
    use ide_workspace::settings::SettingsScope;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn returns_cached_javadoc_without_running_maven() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("repo");
        let repo = base.join("m2");
        let attachment = repo.join("org/example/demo/1.2.3/demo-1.2.3-javadoc.jar");
        std::fs::create_dir_all(attachment.parent().unwrap()).unwrap();
        std::fs::write(&attachment, b"javadoc").unwrap();
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("pom.xml"),
            r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <groupId>com.acme</groupId><artifactId>app</artifactId><version>1.0</version>
  <dependencies>
    <dependency><groupId>org.example</groupId><artifactId>demo</artifactId><version>1.2.3</version></dependency>
  </dependencies>
</project>"#,
        )
        .unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        set_settings(
            &host,
            "main",
            SettingsScope::Project,
            "languages.java.maven.localRepository",
            &serde_json::to_string(&repo.to_string_lossy()).unwrap(),
        )
        .unwrap();
        let path = maven_download_artifact(
            &host,
            "main",
            "pom.xml".into(),
            "org.example".into(),
            "demo".into(),
            "1.2.3".into(),
            "javadoc".into(),
            RequestId(7),
        )
        .await
        .unwrap();
        assert_eq!(path, Some(ide_core::canonicalize(&attachment).unwrap().to_string_lossy().into_owned()));
        assert!(
            maven_download_artifact(
                &host,
                "main",
                "pom.xml".into(),
                "org.example".into(),
                "demo".into(),
                "1.2.3".into(),
                "../evil".into(),
                RequestId(8),
            )
            .await
            .is_err()
        );
        host.close_project("main");
    }
}

#[cfg(test)]
mod maven_generate_wrapper_tests {
    use super::*;
    use crate::HostConfig;
    use crate::ops::project::set_settings;
    use ide_workspace::settings::SettingsScope;
    use std::fs;

    /// A launcher that writes the wrapper files into its working directory, like the plugin.
    fn fake_maven(dir: &std::path::Path) -> std::path::PathBuf {
        let name = if cfg!(windows) { "fake-mvn.cmd" } else { "fake-mvn" };
        let path = dir.join(name);
        let script = if cfg!(windows) {
            "@echo off\r\n> mvnw echo generated\r\n> mvnw.cmd echo generated\r\n".to_owned()
        } else {
            "#!/bin/sh\nprintf generated > mvnw\nprintf generated > mvnw.cmd\n".to_owned()
        };
        fs::write(&path, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        path
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn writes_the_wrapper_with_the_configured_maven() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("repo");
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("pom.xml"),
            r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <groupId>com.acme</groupId><artifactId>app</artifactId><version>1.0</version>
</project>"#,
        )
        .unwrap();
        let maven = fake_maven(&base);
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        set_settings(
            &host,
            "main",
            SettingsScope::Project,
            "languages.java.maven.home",
            &serde_json::to_string(&maven.to_string_lossy()).unwrap(),
        )
        .unwrap();
        maven_generate_wrapper(&host, "main", "pom.xml".into(), RequestId(9)).await.unwrap();
        assert!(root.join("mvnw").is_file(), "the wrapper scripts land in the project");
        assert!(root.join("mvnw.cmd").is_file());
        assert!(
            maven_generate_wrapper(&host, "main", "missing/pom.xml".into(), RequestId(10)).await.is_err(),
            "a pom outside the model is refused"
        );
        host.close_project("main");
    }
}

#[cfg(test)]
mod maven_property_usages_tests {
    use super::*;
    use crate::HostConfig;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn finds_definition_and_references_across_poms() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("repo");
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::create_dir_all(root.join("lib")).unwrap();
        let parent = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <groupId>com.acme</groupId><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging>
  <properties><shared.version>3.14.0</shared.version></properties>
  <modules><module>app</module><module>lib</module></modules>
</project>"#;
        std::fs::write(root.join("pom.xml"), parent).unwrap();
        let app = r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <parent><groupId>com.acme</groupId><artifactId>parent</artifactId><version>1.0</version></parent>
  <artifactId>app</artifactId>
  <dependencies>
    <dependency><groupId>org.apache.commons</groupId><artifactId>commons-lang3</artifactId><version>${shared.version}</version></dependency>
  </dependencies>
</project>"#;
        std::fs::write(root.join("app/pom.xml"), app).unwrap();
        std::fs::write(
            root.join("lib/pom.xml"),
            r#"<project xmlns="http://maven.apache.org/POM/4.0.0">
  <parent><groupId>com.acme</groupId><artifactId>parent</artifactId><version>1.0</version></parent>
  <artifactId>lib</artifactId>
  <dependencies>
    <dependency><groupId>g</groupId><artifactId>a</artifactId><version>${shared.version}</version></dependency>
  </dependencies>
</project>"#,
        )
        .unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let at = app.find("${shared.version}").unwrap();
        let pos = Pos::new(
            app[..at].matches('\n').count() as u32,
            app[..at].rsplit('\n').next().unwrap().encode_utf16().count() as u32 + 3,
        );
        let locations =
            maven_property_usages(&host, "main", "app/pom.xml".into(), pos, RequestId(1)).await.unwrap().unwrap();
        assert_eq!(locations.len(), 3);
        let expected = |p: PathBuf| Location::file(p, Range::default()).path;
        assert!(locations.iter().any(|l| l.path == expected(root.join("pom.xml"))));
        assert!(locations.iter().any(|l| l.path == expected(root.join("app/pom.xml"))));
        assert!(locations.iter().any(|l| l.path == expected(root.join("lib/pom.xml"))));
        host.close_project("main");
    }
}
