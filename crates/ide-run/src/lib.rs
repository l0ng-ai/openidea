//! Run configurations and process management.

mod config;
mod detect;
pub mod dotnet;
pub mod dotnet_tests;
pub mod envfile;
mod external;
pub mod go;
pub mod gradle_jvm;
pub mod import;
pub mod java_agent;
pub mod java_cmdline;
pub mod java_hotswap;
pub mod junit;
pub mod plots;
mod process;
pub mod python_path;
pub mod ruby_preload;
pub mod ruby_reporter;
pub mod scope;
pub mod simulator;
pub mod tomcat;
mod utf8;
#[cfg(windows)]
mod windows_console;
pub mod wrap;
pub mod xcode;
pub mod xcode_clean;
pub mod xcode_index;

pub use detect::cmake::active_build_dir as cmake_active_build_dir;
pub use detect::cmake::cache as cmake_cache;
pub use detect::cmake::presets::{listed as cmake_listed_profiles, load as cmake_presets, profiles as cmake_profiles};
pub use detect::cmake::toolchain as cmake_toolchain;
pub use detect::cmake::{build_configs as cmake_build_configs, file_api as cmake_file_api, prepare as prepare_cmake};
pub use process::{CondaEnvironment, DetachedProcessKills, DirectStop, ProcessManager, RunClient, StartOptions};
pub use utf8::OutputDecoder;
#[cfg(windows)]
pub use windows_console::{interrupt, run_interrupt_helper};

use ide_core::{IdeResult, RunId};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RunConfig {
    /// Stable id, e.g. `npm:dev`, `cargo:run:app`, or a uuid for user-defined.
    pub id: String,
    pub name: String,
    /// `npm` | `cargo` | `gradle` | `maven` | `go` | `python` | `pytest` | `make` | `shell` …
    pub kind: String,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<ide_core::IpcPath>,
    pub env: BTreeMap<String, String>,
    /// Detected configs are regenerated; user configs persist in `.openidea/run.toml`.
    pub detected: bool,
    /// Test runner configs render results in the test tree.
    pub is_test: bool,
    /// DAP adapter that can debug this config, if any.
    pub debug_adapter: Option<String>,
    /// "Allow multiple instances": Run on a running config starts another one instead of restarting it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[specta(optional)]
    pub allow_parallel: bool,
    /// Options of user-defined configurations (all optional; old `run.toml` files load unchanged).
    #[serde(flatten)]
    pub extras: RunExtras,
}

/// How a Java launch builds the project before starting (IDEA's Before launch › Build).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum BuildPolicy {
    /// Build the way this project's backend does it: incremental when possible.
    #[default]
    Automatic,
    /// Incremental build (IDEA's "Build"/Make).
    Make,
    /// Clean the output, then build (IDEA's Rebuild).
    Rebuild,
    /// Do not build; still resolve the module, JDK and classpath.
    NoBuild,
    /// Incremental build; a project with compile errors may still start with its last
    /// successfully compiled classes (IDEA's "Build, no error check").
    MakeAndContinueOnErrors,
}

impl BuildPolicy {
    /// The spelling used in `run.toml` and the run configuration dialog.
    pub fn key(self) -> &'static str {
        match self {
            Self::Automatic => "automatic",
            Self::Make => "make",
            Self::Rebuild => "rebuild",
            Self::NoBuild => "noBuild",
            Self::MakeAndContinueOnErrors => "makeAndContinueOnErrors",
        }
    }
}

/// A step run before a configuration launches; a failing step aborts the launch.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BeforeLaunchTask {
    /// `run` (another configuration id) | `build` (project, or `target` = CMake build id) |
    /// `tool` (external tool id) |
    /// `command` (a shell command line) | `toolWindow` (tool window id) |
    /// `maven` / `gradle` (goals or tasks command line) |
    /// `dotnetBuild` (the configuration's own project) |
    /// `unrealBuild` / `unrealCook` (the name of a build target; empty = the editor's).
    pub kind: String,
    #[specta(optional)]
    #[serde(default)]
    pub target: String,
    /// Build tool project directory, relative to the opened project when possible.
    #[specta(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_dir: Option<String>,
}

fn yes() -> bool {
    true
}

fn is_true(b: &bool) -> bool {
    *b
}

/// Replaces both Compose launch fields; an absent pair inherits the target's current values.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ComposeOverride {
    pub ports: Vec<String>,
    pub run_options: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RunExtras {
    /// Owning module, independent of the working directory; also supplies a JVM application's classpath.
    /// Empty means the project root.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub module: Option<String>,
    /// Values of the configuration type's own form fields (the command line derives from them).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[specta(optional)]
    pub params: BTreeMap<String, String>,
    /// Folder in the Run/Debug Configurations tree.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub folder: Option<String>,
    /// Stored in the workspace (`.openidea/run.local.toml`, not shared) instead of `run.toml`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[specta(optional)]
    pub local: bool,
    /// Off: the process gets only the configured variables.
    #[serde(default = "yes", skip_serializing_if = "is_true")]
    #[specta(optional)]
    pub include_system_env: bool,
    /// `.env` files (relative to the project root) loaded before `env`, in order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub env_files: Vec<String>,
    /// "Redirect input from": the process reads this file as stdin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub stdin_file: Option<String>,
    /// "Save console output to file" (overwritten on each run).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub output_file: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub before_launch: Vec<BeforeLaunchTask>,
    /// Before launch build for JVM launches; unset keeps the project's default (incremental).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub build_policy: Option<BuildPolicy>,
    /// Compound configurations: ids of the configurations started together.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub compound: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[specta(optional)]
    pub show_on_stdout: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[specta(optional)]
    pub show_on_stderr: bool,
    /// Overrides Settings › Run › "Show the Run tool window when a process starts".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub open_tool_window: Option<bool>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[specta(optional)]
    pub focus_tool_window: bool,
    /// "Emulate terminal in output console": the process runs on a pseudo-terminal
    /// (colours, line editing, full-screen programs); the console renders it as a terminal.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[specta(optional)]
    pub emulate_terminal: bool,
    /// "Run with elevated privileges": start the process as administrator (UAC on Windows).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[specta(optional)]
    pub elevated: bool,
    /// Shell command line run on Stop before the process is signalled (e.g. `docker stop <name>`),
    /// with the run's working directory and environment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub stop_command: Option<String>,
    /// Settings › Run Targets id the process runs on (over SSH); `None` = this machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub compose_override: Option<ComposeOverride>,
    /// The test framework a test configuration runs when detection recognised one that the
    /// command line doesn't name (a `package.json` script running `playwright test`): picks the
    /// test output parser and how a single test is selected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub test_runner: Option<String>,
    /// Jest / Vitest "Watch for changes": the run stays alive and reruns the tests after each edit.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[specta(optional)]
    pub watch: bool,
    /// The plugin executor a launch goes through ("Run with <title>"): the plugin's id. Set
    /// on the launched copy, not saved; the plugin's executor-bound Java agent loads only then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub executor: Option<String>,
    /// The command line the console shows instead of the one actually run, set while preparing
    /// a launch whose real command is a generated script (an Xcode run); never saved.
    #[serde(skip)]
    #[specta(skip)]
    pub display: Option<String>,
}

impl Default for RunExtras {
    fn default() -> Self {
        Self {
            module: None,
            params: BTreeMap::new(),
            folder: None,
            local: false,
            include_system_env: true,
            env_files: Vec::new(),
            stdin_file: None,
            output_file: None,
            before_launch: Vec::new(),
            build_policy: None,
            compound: Vec::new(),
            show_on_stdout: false,
            show_on_stderr: false,
            open_tool_window: None,
            focus_tool_window: false,
            emulate_terminal: false,
            elevated: false,
            stop_command: None,
            target: None,
            compose_override: None,
            test_runner: None,
            watch: false,
            executor: None,
            display: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OutputChunk {
    Stdout {
        text: String,
    },
    Stderr {
        text: String,
    },
    /// System message from the IDE (command line echo, exit code).
    System {
        text: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RunInfo {
    pub id: RunId,
    pub config_id: String,
    pub name: String,
    pub pid: Option<u32>,
    pub running: bool,
    /// Runs on a pseudo-terminal: output is raw terminal data, input goes in keystroke by keystroke.
    pub pty: bool,
}

/// Snapshot and live output binding returned when reattaching to a running process.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RunAttach {
    pub info: RunInfo,
    pub config: RunConfig,
    pub buffered: Vec<OutputChunk>,
}

pub use external::{EXTERNAL_PREFIX, ExternalDetection, is_plugin_owned, set_external_detection};

/// What a Python run gets unless its configuration sets it: unbuffered output, and the variable
/// loguru, colorama and others read to print colours although the console is a pipe.
pub const PYTHON_ENV: [(&str, &str); 2] = [("PYTHONUNBUFFERED", "1"), ("PYCHARM_HOSTED", "1")];

/// Kinds whose command is a Python interpreter (or a runner of one): they get the project
/// interpreter, `PYTHON_ENV` and the interpreter paths on `PYTHONPATH`.
pub fn is_python_kind(kind: &str) -> bool {
    matches!(
        kind,
        "python"
            | "pytest"
            | "unittest"
            | "doctest"
            | "django-test"
            | "django"
            | "flask"
            | "fastapi"
            | "celery"
            | "sphinx"
    )
}

/// Whether the project at `root` lists no detected configuration of `kind` (see `detect`).
pub fn hides_detected_kind(root: &Path, kind: &str) -> bool {
    detect::hides_detected_kind(root, kind)
}

/// Detects configs from package.json scripts, Cargo.toml targets, build.gradle(.kts),
/// pom.xml, go.mod, pyproject/pytest, Makefile.
pub fn detect(root: &Path) -> Vec<RunConfig> {
    detect::detect(root)
}

/// Detects configurations excluding the supplied project-relative Maven POM paths.
pub fn detect_excluding(root: &Path, excluded_poms: &[PathBuf]) -> Vec<RunConfig> {
    detect::detect_excluding(root, excluded_poms)
}

/// Detects configurations with explicit CMake profiles, or legacy discovery when absent.
pub fn detect_with_profiles(
    root: &Path,
    excluded_poms: &[PathBuf],
    profiles: Option<&[ide_core::settings::CMakeProfile]>,
) -> Vec<RunConfig> {
    detect::detect_with_profiles(root, excluded_poms, profiles)
}

/// Detects configurations with the CMake settings: their profiles and the presets of the root
/// CMake project, and the presets of nested CMake projects.
pub fn detect_with_cmake(
    root: &Path,
    excluded_poms: &[PathBuf],
    cmake: &ide_core::settings::CMakeSettings,
    toolchains: &[ide_core::settings::Toolchain],
) -> Vec<RunConfig> {
    detect::detect_with_cmake(root, excluded_poms, cmake, toolchains)
}

/// Detects only CMake configurations (avoiding unrelated language detectors).
pub fn detect_cmake(
    root: &Path,
    cmake: &ide_core::settings::CMakeSettings,
    toolchains: &[ide_core::settings::Toolchain],
    skip_dir: &dyn Fn(&Path) -> bool,
    linked: &[PathBuf],
) -> Vec<RunConfig> {
    detect::detect_cmake_only(root, cmake, toolchains, &detect::Search::new(skip_dir, linked))
}

/// Like [`detect_with_cmake`], skipping subdirectories for which `skip_dir` returns `true`
/// (user-excluded folders, Project Structure excludes, and detected linked worktrees).
/// The projects in `linked` folders are listed too, wherever they are.
/// Pass `None` for `excluded_poms` to skip Maven discovery entirely.
pub fn detect_with_cmake_skipping(
    root: &Path,
    excluded_poms: Option<&[PathBuf]>,
    cmake: &ide_core::settings::CMakeSettings,
    toolchains: &[ide_core::settings::Toolchain],
    unreal: &ide_core::settings::UnrealSettings,
    skip_dir: &dyn Fn(&Path) -> bool,
    linked: &[PathBuf],
) -> Vec<RunConfig> {
    detect::detect_with_cmake_skipping(
        root,
        excluded_poms,
        cmake,
        toolchains,
        &detect::Search::new(skip_dir, linked).with_unreal(unreal),
    )
}

/// Saved configurations (and removed ids) of the active CMake profile that still carry the ids
/// it had when every profile was detected (`cmake:profile:<n>:…`), renamed to the ids detection
/// gives them now, so their program arguments, environment and before-launch tasks still apply.
pub fn upgrade_cmake_profile_ids(
    root: &Path,
    cmake: &ide_core::settings::CMakeSettings,
    saved: &mut [RunConfig],
    suppressed: &mut [String],
) {
    let Some(legacy) = detect::cmake::legacy_prefix(root, cmake) else { return };
    let upgrade = |id: &mut String| {
        if let Some(new) = detect::cmake::upgrade_id(id, &legacy) {
            *id = new;
        }
    };
    for config in saved {
        upgrade(&mut config.id);
        config
            .extras
            .before_launch
            .iter_mut()
            .filter(|t| matches!(t.kind.as_str(), "run" | "build"))
            .for_each(|t| upgrade(&mut t.target));
        config.extras.compound.iter_mut().for_each(upgrade);
    }
    suppressed.iter_mut().for_each(upgrade);
}

/// Keeps edits to CMake profile configurations while refreshing their generated launch details.
pub fn refresh_saved_cmake_profiles(saved: &mut [RunConfig], detected: &[RunConfig]) {
    for config in saved {
        if let Some(fresh) = detected
            .iter()
            .find(|d| d.id == config.id && d.kind == config.kind && d.extras.params.contains_key("cmakeProfile"))
        {
            detect::cmake::refresh_saved(config, fresh);
        }
    }
}

/// Keeps saved Unreal Engine configurations on the programs of the chosen configuration.
pub fn refresh_saved_unreal(saved: &mut [RunConfig], detected: &[RunConfig]) {
    detect::refresh_saved_unreal(saved, detected);
}

/// Configurations of the Maven / Gradle builds a user linked explicitly, at any depth below `root` or outside it.
pub fn detect_builds(root: &Path, maven: &[PathBuf], gradle: &[PathBuf]) -> Vec<RunConfig> {
    detect::detect_builds(root, maven, gradle)
}

/// Configurations linking `dir` (Project Structure's `linkedProjects`) would add, whatever is linked now.
pub fn detect_linkable(
    root: &Path,
    dir: &Path,
    cmake: &ide_core::settings::CMakeSettings,
    toolchains: &[ide_core::settings::Toolchain],
) -> Vec<RunConfig> {
    detect::detect_linkable(root, dir, cmake, toolchains)
}

/// Reads `<root>/.openidea/run.toml`; a missing file yields no configs.
pub fn load_user_configs(root: &Path) -> IdeResult<Vec<RunConfig>> {
    config::load(root)
}

/// Writes `<root>/.openidea/run.toml` (and the workspace-local `run.local.toml` for
/// configurations not stored as project files), preserving unrelated content.
pub fn save_user_configs(root: &Path, configs: &[RunConfig]) -> IdeResult<()> {
    config::save(root, configs, &[])
}

/// Detected ids explicitly removed in this workspace.
pub fn load_suppressed_config_ids(root: &Path) -> IdeResult<Vec<String>> {
    config::load_suppressed(root)
}

/// Saves user configurations and suppresses explicitly removed detections.
/// Saving a configuration with a suppressed id restores that id.
pub fn save_user_configs_with_removals(
    root: &Path,
    configs: &[RunConfig],
    removed_detected_ids: &[String],
) -> IdeResult<()> {
    config::save(root, configs, removed_detected_ids)
}

/// Configuration templates (per-type defaults for new configurations) from `run.toml`.
pub fn load_templates(root: &Path) -> IdeResult<Vec<RunConfig>> {
    config::load_templates(root)
}

pub fn save_templates(root: &Path, templates: &[RunConfig]) -> IdeResult<()> {
    config::save_templates(root, templates)
}

/// The environment runs inherit (unless "Include system environment variables" is off).
pub fn system_env() -> BTreeMap<String, String> {
    strings(ide_core::process::host_vars())
}

/// [`system_env`] of a run in the project at `root`: the project's environment (its direnv
/// `.envrc`) included.
pub fn system_env_in(root: &Path) -> BTreeMap<String, String> {
    strings(ide_core::process::host_vars_in(root))
}

fn strings(vars: impl Iterator<Item = (std::ffi::OsString, std::ffi::OsString)>) -> BTreeMap<String, String> {
    vars.filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

/// Complete environment for a preparatory tool belonging to this run configuration.
pub fn resolved_env(root: &Path, config: &RunConfig) -> IdeResult<BTreeMap<String, String>> {
    process::resolved_env(root, config)
}

/// What `config` sets for its process: its `.env` files, its own variables and the search path
/// its program is found on. Unlike [`resolved_env`], without the inherited variables.
pub fn configured_env(root: &Path, config: &RunConfig) -> IdeResult<BTreeMap<String, String>> {
    process::configured_env(root, config)
}

/// Run configurations from another IDE's project file (`.vscode/launch.json`), not yet saved:
/// names already in `existing` are skipped, so importing again adds nothing twice.
pub fn import_configs(
    root: &Path,
    source: import::RunImportSource,
    existing: &[RunConfig],
) -> IdeResult<import::RunImport> {
    // `${env:NAME}` reads what a run inherits, the login shell's variables included.
    import::import(root, source, existing, &process::inherited_env(root))
}

/// Path of the user run configuration file for `root`.
pub fn user_configs_path(root: &Path) -> PathBuf {
    config::config_path(root)
}

/// The project's local run configurations, which Git ignores (`run.local.toml`).
pub fn local_configs_path(root: &Path) -> PathBuf {
    config::local_path(root)
}

#[cfg(test)]
mod linkage_tests {
    #[test]
    fn detection_skips_unlinked_maven_roots() {
        let tmp = tempfile::tempdir().unwrap();
        for name in ["a", "b"] {
            std::fs::create_dir(tmp.path().join(name)).unwrap();
            std::fs::write(tmp.path().join(name).join("pom.xml"), "<project/>").unwrap();
        }
        let configs = super::detect_excluding(tmp.path(), &["a/pom.xml".into()]);
        assert!(configs.iter().any(|c| c.kind == "maven"));
        assert!(
            configs
                .iter()
                .filter(|c| c.kind == "maven")
                .all(|c| c.cwd.as_ref().is_some_and(|d| d.as_ref() == std::path::Path::new("b")))
        );
    }
}

#[cfg(test)]
mod python_kind_tests {
    use super::is_python_kind;

    #[test]
    fn sphinx_is_a_python_kind() {
        assert!(is_python_kind("sphinx"));
        assert!(is_python_kind("django"));
        assert!(is_python_kind("celery"));
        assert!(!is_python_kind("cargo"));
    }
}
