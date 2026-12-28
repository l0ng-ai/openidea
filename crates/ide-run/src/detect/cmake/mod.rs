//! CMake targets come from the File API codemodel, including evaluated subdirectories.
//! A Ninja build that was configured elsewhere is read from `build.ninja` until that reply exists.

pub mod cache;
pub mod file_api;
mod ninja;
pub mod presets;
pub mod toolchain;

use super::{ConfigExt, config};
use crate::{BeforeLaunchTask, RunConfig};
use file_api::TargetKind;
use ide_core::build_jobs::append_default_jobs;
use ide_core::settings::{self, CMakeProfile};
use std::fs;
use std::path::Path;

fn before(config: &mut RunConfig, id: &str) {
    config.extras.before_launch.push(BeforeLaunchTask {
        kind: "build".into(),
        target: id.into(),
        ..Default::default()
    });
}

/// Param set on a configure configuration whose build directory has no described targets yet.
/// The targets (and their run configurations) only show up once it has run, so the IDE runs it
/// by itself, as CLion reloads the CMake project.
pub const NEEDS_CONFIGURE: &str = "cmakeNeedsConfigure";

/// `build` must be configured before its targets are known: not configured at all, or configured
/// without a File API codemodel and without the Ninja file CMake already generated.
/// `cmake --build` regenerates a configured directory by itself, but never answers new queries.
fn needs_configure(build: &Path, root: &Path) -> bool {
    !build.join("CMakeCache.txt").is_file() || !described(build, root)
}

/// Whether the cache a configure wrote already holds `defines`: one that does not keeps its old
/// values, so the profile's cache variables need a configure before the build.
fn cache_holds_defines(build: &Path, defines: &[String]) -> bool {
    if defines.is_empty() {
        return true;
    }
    let cache = std::fs::read_to_string(build.join("CMakeCache.txt")).unwrap_or_default();
    ide_core::settings::cache_holds(&cache, defines)
}

/// Targets the IDE can list without configuring again.
fn described(build: &Path, root: &Path) -> bool {
    file_api::read(build)
        .and_then(|reply| reply.codemodel())
        .is_some_and(|model| source_matches(model.source.as_deref(), root))
        || ninja::codemodel(build, root).is_some()
}

fn source_matches(source: Option<&Path>, root: &Path) -> bool {
    let source = source.unwrap_or(root);
    source.canonicalize().ok() == root.canonicalize().ok()
}

#[derive(Default)]
struct Names {
    contexts: Vec<(String, String)>,
}

impl Names {
    fn push(&mut self, out: &mut Vec<RunConfig>, config: RunConfig, dir: &str, profile: &str) {
        self.contexts.push((dir.replace('\\', "/"), profile.into()));
        out.push(config);
    }

    fn apply(self, configs: &mut [RunConfig]) {
        let names: Vec<_> = configs.iter().map(|c| c.name.clone()).collect();
        for (index, config) in configs.iter_mut().enumerate() {
            let duplicates: Vec<_> = names.iter().enumerate().filter(|(_, name)| **name == names[index]).collect();
            if duplicates.len() < 2 {
                continue;
            }
            let (dir, profile) = &self.contexts[index];
            let needs_dir = duplicates.iter().any(|(other, _)| *other != index && self.contexts[*other].1 == *profile);
            let mut context = Vec::new();
            if !profile.is_empty() {
                context.push(profile.clone());
            }
            if needs_dir {
                context.push(format!("{}/", dir.trim_end_matches('/')));
            }
            if !context.is_empty() {
                config.name = format!("{} [{}]", config.name, context.join(" · "));
            }
        }
    }
}

pub(super) fn detect(root: &Path, profiles: Option<&[CMakeProfile]>, out: &mut Vec<RunConfig>) {
    let start = out.len();
    let mut names = Names::default();
    detect_configs(root, profiles, out, &mut names);
    names.apply(&mut out[start..]);
}

fn detect_configs(root: &Path, profiles: Option<&[CMakeProfile]>, out: &mut Vec<RunConfig>, names: &mut Names) {
    if !root.join("CMakeLists.txt").is_file() {
        return;
    }
    if let Some(profiles) = profiles {
        // As in CLion, only the active profile (the first: see `presets::profiles`) builds and
        // runs; its configurations keep the same ids whichever profile is active, so their
        // customizations survive switching.
        if let Some(profile) = profiles.first() {
            detect_profile(root, profile, out, names);
        }
        return;
    }
    let mut builds = Vec::new();
    if let Ok(entries) = fs::read_dir(root) {
        builds.extend(entries.flatten().filter_map(|e| {
            let p = e.path();
            (p.is_dir() && p.join("CMakeCache.txt").is_file()).then_some(p)
        }));
    }
    if builds.is_empty() {
        builds.push(root.join("build"));
    }
    builds.sort();
    builds.dedup();
    for build in builds {
        let dir = build.strip_prefix(root).unwrap_or(&build).to_string_lossy().replace('\\', "/");
        let configuration = fs::read_to_string(build.join("CMakeCache.txt"))
            .ok()
            .and_then(|cache| {
                let values = cache.lines().find_map(|line| line.strip_prefix("CMAKE_CONFIGURATION_TYPES:STRING="))?;
                Some(if values.split(';').any(|c| c == "Debug") {
                    "Debug".to_owned()
                } else {
                    values.split(';').find(|s| !s.is_empty())?.to_owned()
                })
            })
            .unwrap_or_else(|| "Debug".into());
        let prefix = format!("cmake:{dir}");
        let configure_id = format!("{prefix}:configure");
        let build_id = format!("{prefix}:build");
        let mut args = vec!["-S", ".", "-B", &dir, "-DCMAKE_EXPORT_COMPILE_COMMANDS=ON"];
        if !build.join("CMakeCache.txt").is_file() {
            args.push("-DCMAKE_BUILD_TYPE=Debug");
        }
        let mut configure = config(&configure_id, "CMake Configure", "cmake", "cmake", &args);
        configure.extras.params.insert("buildDir".into(), dir.clone());
        let configured = !needs_configure(&build, root);
        if !configured {
            configure.extras.params.insert(NEEDS_CONFIGURE.into(), "true".into());
        }
        names.push(out, configure, &dir, "");
        let mut all =
            config(&build_id, "CMake Build", "cmake", "cmake", &["--build", &dir, "--config", &configuration]);
        append_default_jobs(&mut all.args);
        if !configured {
            before(&mut all, &configure_id);
        }
        names.push(out, all, &dir, "");
        let mut test = config(
            format!("{prefix}:test"),
            "CTest",
            "cmake",
            "ctest",
            &["--test-dir", &dir, "-C", &configuration, "--output-on-failure"],
        );
        before(&mut test, &build_id);
        mark_ctest(&mut test);
        names.push(out, test, &dir, "");
        let mut install = config(
            format!("{prefix}:install"),
            "CMake Install",
            "cmake",
            "cmake",
            &["--install", &dir, "--config", &configuration],
        );
        before(&mut install, &build_id);
        names.push(out, install, &dir, "");
        targets(root, &build, &dir, &prefix, None, out, names);
    }
}

/// Configure parameter: the generator the profile's preset names.
const PRESET_GENERATOR: &str = "presetGenerator";

/// Configurations of the active profile; ids start with [`ACTIVE`].
fn detect_profile(root: &Path, profile: &CMakeProfile, out: &mut Vec<RunConfig>, names: &mut Names) {
    let dir = if profile.build_dir.trim().is_empty() {
        default_build_dir(&profile.build_type)
    } else {
        profile.build_dir.clone()
    };
    let build = root.join(&dir);
    let preset = profile.preset.as_ref();
    // CLion's build options accept cache variables, which only a configure takes.
    let (build_defines, build_options) = settings::split_build_args(&profile.build_args);
    let prefix = ACTIVE;
    let configure_id = format!("{prefix}:configure");
    let build_id = format!("{prefix}:build");
    let start = out.len();
    let mut configure = match preset {
        // The preset sets the generator and cache variables; only the compilation database is forced.
        Some(preset) => config(&configure_id, "CMake Configure", "cmake", "cmake", &["--preset", &preset.configure]),
        None => {
            let mut configure = config(&configure_id, "CMake Configure", "cmake", "cmake", &["-S", ".", "-B", &dir]);
            if !profile.generator.trim().is_empty() {
                configure.args.extend(["-G".into(), profile.generator.clone()]);
            }
            configure.args.push(format!("-DCMAKE_BUILD_TYPE={}", profile.build_type));
            configure
        }
    };
    configure.args.push("-DCMAKE_EXPORT_COMPILE_COMMANDS=ON".into());
    configure.args.extend_from_slice(&profile.cmake_args);
    configure.args.extend_from_slice(&build_defines);
    configure.extras.params.insert("buildDir".into(), dir.clone());
    if preset.is_some() && !profile.generator.trim().is_empty() {
        configure.extras.params.insert(PRESET_GENERATOR.into(), profile.generator.clone());
    }
    let configured = !needs_configure(&build, root) && cache_holds_defines(&build, &build_defines);
    if !configured {
        configure.extras.params.insert(NEEDS_CONFIGURE.into(), "true".into());
    }
    names.push(out, configure, &dir, &profile.name);
    let mut all = config(&build_id, "CMake Build", "cmake", "cmake", &[]);
    all.args = build_head(Some(profile), &dir);
    if preset.and_then(|p| p.build.as_ref()).is_none() && !profile.build_type.is_empty() {
        all.args.extend(["--config".into(), profile.build_type.clone()]);
    }
    all.args.extend_from_slice(&build_options);
    append_default_jobs(&mut all.args);
    if !configured {
        before(&mut all, &configure_id);
    }
    names.push(out, all, &dir, &profile.name);
    let mut test = match preset.and_then(|p| p.test.as_deref()) {
        Some(test) => config(format!("{prefix}:test"), "CTest", "cmake", "ctest", &["--preset", test]),
        None => {
            let mut test = config(format!("{prefix}:test"), "CTest", "cmake", "ctest", &["--test-dir", &dir]);
            if !profile.build_type.is_empty() {
                test.args.extend(["-C".into(), profile.build_type.clone()]);
            }
            test
        }
    };
    test.args.push("--output-on-failure".into());
    before(&mut test, &build_id);
    mark_ctest(&mut test);
    names.push(out, test, &dir, &profile.name);
    // CLion's Build › Install: `cmake --install` of the profile's build directory, built first.
    let mut install = config(format!("{prefix}:install"), "CMake Install", "cmake", "cmake", &["--install", &dir]);
    if !profile.build_type.is_empty() {
        install.args.extend(["--config".into(), profile.build_type.clone()]);
    }
    before(&mut install, &build_id);
    names.push(out, install, &dir, &profile.name);
    targets(root, &build, &dir, prefix, Some(profile), out, names);
    for config in &mut out[start..] {
        config.env = profile.env.clone();
        config.extras.params.insert("cmakeProfile".into(), profile.name.clone());
        config.extras.params.insert("cmakeToolchain".into(), profile.toolchain.clone());
        // The toolchain's own cmake (and the ctest next to it), named as its image names them
        // for a Docker toolchain: this machine's executable suffix would not apply there.
        if let Some(cmake) = &profile.cmake_program {
            let ctest = if profile.container {
                toolchain::container_ctest_next_to(cmake)
            } else {
                toolchain::ctest_next_to(cmake)
            };
            match config.command.as_str() {
                "cmake" => config.command = cmake.to_string_lossy().into_owned(),
                "ctest" => config.command = ctest.to_string_lossy().into_owned(),
                _ => {}
            }
        }
        if let (Some(debugger), "cmake-application") = (&profile.debugger, config.kind.as_str()) {
            config.extras.params.insert("debugger".into(), debugger.to_string_lossy().into_owned());
        }
    }
}

/// Id prefix of the active profile's configurations.
pub const ACTIVE: &str = "cmake:profile";

/// Before only the active profile was detected, every saved profile had configurations, their
/// ids prefixed by `cmake:profile:<position in the saved profiles>:`. The prefix the active
/// profile had then, `None` when it is a preset (presets came later).
pub fn legacy_prefix(root: &Path, settings: &ide_core::settings::CMakeSettings) -> Option<String> {
    let active = presets::profiles(root, settings, &[])?.into_iter().next()?;
    if active.preset.is_some() {
        return None;
    }
    let index = settings.profiles.as_ref()?.iter().position(|p| p.name == active.name)?;
    Some(format!("{ACTIVE}:{index}:"))
}

/// `id` under the active profile's current prefix when it has the `legacy` one.
pub fn upgrade_id(id: &str, legacy: &str) -> Option<String> {
    let rest = id.strip_prefix(legacy)?;
    if matches!(rest, "configure" | "build" | "test") {
        return Some(format!("{ACTIVE}:{rest}"));
    }
    let (_, target) = rest.split_once(':')?;
    Some(format!("{ACTIVE}:target:{target}"))
}

/// Refreshes the launch details generated from the active profile when a saved edit wins.
pub(crate) fn refresh_saved(saved: &mut RunConfig, detected: &RunConfig) {
    let switched = saved.extras.params.get("cmakeProfile") != detected.extras.params.get("cmakeProfile");
    saved.command.clone_from(&detected.command);
    if detected.kind == "cmake" && switched {
        saved.args.clone_from(&detected.args);
    }
    for key in [
        "buildDir",
        "cmakeProfile",
        "cmakeToolchain",
        NEEDS_CONFIGURE,
        "cmakeTargetKind",
        "cmakeSources",
        "cmakeSourceRoot",
        "cmakeCanonicalSourceRoot",
        "debugger",
    ] {
        if let Some(value) = detected.extras.params.get(key) {
            saved.extras.params.insert(key.into(), value.clone());
        } else {
            saved.extras.params.remove(key);
        }
    }
}

/// A profile's build directory when it names none, as CLion: `cmake-build-debug`, or
/// `cmake-build-default` for the "Default" (empty) build type.
/// The build directory of the active CMake profile (or enabled preset), absolute: where its
/// `compile_commands.json` is. `None` without saved profiles or enabled presets (the automatic
/// discovery of configured build directories has no active one).
pub fn active_build_dir(
    root: &Path,
    settings: &ide_core::settings::CMakeSettings,
    toolchains: &[ide_core::settings::Toolchain],
) -> Option<std::path::PathBuf> {
    let profile = presets::profiles(root, settings, toolchains)?.into_iter().next()?;
    let dir = if profile.build_dir.trim().is_empty() {
        default_build_dir(&profile.build_type)
    } else {
        profile.build_dir.clone()
    };
    Some(root.join(dir))
}

pub fn default_build_dir(build_type: &str) -> String {
    let build_type = if build_type.is_empty() { "default".to_owned() } else { build_type.to_lowercase() };
    format!("cmake-build-{build_type}")
}

/// `cmake --build` with the profile's build preset, else with its directory.
fn build_head(profile: Option<&CMakeProfile>, dir: &str) -> Vec<String> {
    match profile.and_then(|p| p.preset.as_ref()).and_then(|p| p.build.as_deref()) {
        Some(build) => vec!["--build".into(), "--preset".into(), build.into()],
        None => vec!["--build".into(), dir.into()],
    }
}

/// Configure configurations start with `-S` (options) or `--preset`.
fn is_configure(config: &RunConfig) -> bool {
    config.kind == "cmake" && config.args.first().is_some_and(|a| a == "-S" || a == "--preset")
}

fn targets(
    root: &Path,
    build: &Path,
    dir: &str,
    prefix: &str,
    profile: Option<&CMakeProfile>,
    out: &mut Vec<RunConfig>,
    names: &mut Names,
) {
    let model = file_api::read(build)
        .and_then(|reply| reply.codemodel())
        .filter(|model| source_matches(model.source.as_deref(), root))
        .or_else(|| ninja::codemodel(build, root));
    let Some(model) = model else { return };
    // CLion's build options accept cache variables, which only a configure takes.
    let build_options = profile.map(|p| settings::split_build_args(&p.build_args).1).unwrap_or_default();
    let source_root = model.source.clone().unwrap_or_else(|| root.into());
    let canonical_root = ide_core::canonicalize(&source_root).unwrap_or(source_root);
    let matched_name = profile.and_then(|profile| {
        let names = model.configurations.iter().map(|configuration| configuration.name.as_str());
        names.clone().find(|&name| name == profile.build_type).or_else(|| {
            let mut matching = names.filter(|name| name.eq_ignore_ascii_case(&profile.build_type));
            let name = matching.next()?;
            matching.next().is_none().then_some(name)
        })
    });
    for (index, configuration) in model.configurations.iter().enumerate() {
        let name = configuration.name.as_str();
        // The profile's configuration; with CLion's "Default" build type (empty), the first one.
        let wanted = |p: &CMakeProfile| {
            if p.build_type.is_empty() { index == 0 } else { name.is_empty() || Some(name) == matched_name }
        };
        if profile.is_some_and(|p| !wanted(p)) {
            continue;
        }
        let label = profile.map_or(name, |p| p.name.as_str());
        for target in &configuration.targets {
            let runnable = target.kind == TargetKind::Executable;
            // Interface libraries with sources have a build rule even though they produce no artifact.
            let interface_with_sources = target.kind == TargetKind::InterfaceLibrary && !target.sources.is_empty();
            if target.generator_provided
                || !(runnable || target.kind.is_buildable_library() || target.custom_target || interface_with_sources)
            {
                continue;
            }
            // One configuration per target for the active profile; automatic discovery can see
            // several configurations of a multi-config build directory.
            let id = match profile {
                Some(_) => format!("{prefix}:target:{}", target.name),
                None => format!("{prefix}:{name}:{}", target.name),
            };
            let target_build_id = format!("{id}:build");
            let artifact = target.artifacts.first().filter(|_| runnable);
            let build_name = if artifact.is_some() { format!("Build {}", target.name) } else { target.name.clone() };
            let mut build_config = config(&target_build_id, build_name, "cmake", "cmake", &[]);
            build_config.args = build_head(profile, dir);
            build_config.args.extend(["--target".into(), target.name.clone()]);
            if !name.is_empty() {
                build_config.args.extend(["--config".into(), name.into()]);
            }
            build_config.extras.params.insert("cmakeTargetKind".into(), target.kind.as_str().into());
            if let Some(profile) = profile {
                if name.is_empty() && !profile.build_type.is_empty() {
                    build_config.args.extend(["--config".into(), profile.build_type.clone()]);
                }
                build_config.args.extend_from_slice(&build_options);
                if !build.join("CMakeCache.txt").is_file() {
                    before(&mut build_config, &format!("{prefix}:configure"));
                }
            }
            append_default_jobs(&mut build_config.args);
            names.push(out, build_config, dir, label);
            let Some(artifact) = artifact else { continue };
            let binary = build.join(artifact);
            let mut run =
                config(&id, &target.name, "cmake-application", &binary.to_string_lossy(), &[]).debug("lldb-dap");
            before(&mut run, &target_build_id);
            let sources: Vec<String> =
                target.sources.iter().map(|s| canonical_root.join(s).to_string_lossy().replace('\\', "/")).collect();
            // CLion's Google Test / Catch / Doctest configurations: a test executable's results fill the test tree.
            let framework = test_framework(&canonical_root, &target.sources).or(target.links_gtest.then_some("gtest"));
            if let Some(framework) = framework {
                run = run.test();
                run.extras.test_runner = Some(framework.into());
            }
            run.extras.params.insert("cmakeSources".into(), sources.join("\n"));
            if let Some(recorded) = &model.source {
                run.extras.params.insert("cmakeSourceRoot".into(), recorded.to_string_lossy().into_owned());
                run.extras
                    .params
                    .insert("cmakeCanonicalSourceRoot".into(), canonical_root.to_string_lossy().replace('\\', "/"));
            }
            names.push(out, run, dir, label);
        }
    }
}

/// CTest reports each test it runs: its results fill the test tree.
fn mark_ctest(config: &mut RunConfig) {
    config.is_test = true;
    config.extras.test_runner = Some("ctest".into());
}

/// Bytes of each source read to find its test framework (the includes come first).
const TEST_SCAN_BYTES: u64 = 16 * 1024;

/// The test framework a C++ executable is written with, from the headers its sources include:
/// `gtest` (GoogleTest / GoogleMock), `catch2` (Catch2 v3, whose TeamCity reporter the IDE
/// reads), `doctest`. Catch2 v2 (`catch.hpp`) has no reporter the IDE can read, so its tests
/// run as a plain application.
pub fn test_framework(root: &Path, sources: &[String]) -> Option<&'static str> {
    use std::io::Read;
    for source in sources {
        if !source.rsplit_once('.').is_some_and(|(_, ext)| matches!(ext, "cpp" | "cc" | "cxx" | "c++" | "cu")) {
            continue;
        }
        let Ok(file) = fs::File::open(root.join(source)) else { continue };
        let mut head = Vec::new();
        if file.take(TEST_SCAN_BYTES).read_to_end(&mut head).is_err() {
            continue;
        }
        for line in String::from_utf8_lossy(&head).lines() {
            let Some(include) = line.trim_start().strip_prefix('#').map(str::trim_start) else { continue };
            let Some(header) = include.strip_prefix("include") else { continue };
            // The name between `<>` or `""`, without a trailing comment.
            let header = header.trim_start();
            let header = match header.chars().next() {
                Some('<') => header[1..].split('>').next().unwrap_or_default(),
                Some('"') => header[1..].split('"').next().unwrap_or_default(),
                _ => continue,
            };
            if header.starts_with("gtest/") || header.starts_with("gmock/") {
                return Some("gtest");
            }
            if header.starts_with("catch2/catch_") {
                return Some("catch2");
            }
            if header.ends_with("doctest.h") || header.ends_with("doctest.hpp") {
                return Some("doctest");
            }
        }
    }
    None
}

/// Ordered configure/build commands for a CMake build configuration. Executables and CTest
/// are never executed by Build; only their explicit build prerequisites are accepted.
pub fn build_configs(configs: &[RunConfig], id: &str) -> crate::IdeResult<Vec<RunConfig>> {
    fn visit(
        configs: &[RunConfig],
        id: &str,
        chain: &mut Vec<String>,
        out: &mut Vec<RunConfig>,
    ) -> crate::IdeResult<()> {
        if chain.iter().any(|entry| entry == id) {
            return Err(ide_core::IdeError::invalid("The before launch tasks run in a cycle"));
        }
        let config = configs
            .iter()
            .find(|c| c.id == id)
            .ok_or_else(|| ide_core::IdeError::not_found(format!("Configuration '{id}' no longer exists")))?;
        if !is_configure(config) && !(config.kind == "cmake" && config.args.first().is_some_and(|a| a == "--build")) {
            return Err(ide_core::IdeError::invalid("Not a CMake configure or build configuration"));
        }
        chain.push(id.into());
        for task in &config.extras.before_launch {
            if !matches!(task.kind.as_str(), "run" | "build") || task.target.is_empty() {
                return Err(ide_core::IdeError::invalid("CMake builds require configure/build prerequisites"));
            }
            visit(configs, &task.target, chain, out)?;
        }
        chain.pop();
        if !out.iter().any(|c| c.id == id) {
            out.push(config.clone());
        }
        Ok(())
    }
    let mut out = Vec::new();
    visit(configs, id, &mut Vec::new(), &mut out)?;
    Ok(out)
}

/// Request the File API objects (see [`file_api::QUERIES`]) when executing a configure configuration.
pub fn prepare(config: &RunConfig, cwd: &Path) -> crate::IdeResult<()> {
    if is_configure(config)
        && let Some(dir) = config.extras.params.get("buildDir")
    {
        let build = cwd.join(dir);
        let generator = config.args.windows(2).find(|a| a[0] == "-G").map(|a| a[1].as_str());
        let cache = fs::read_to_string(build.join("CMakeCache.txt")).unwrap_or_default();
        let cached = cache.lines().find_map(|l| l.strip_prefix("CMAKE_GENERATOR:INTERNAL="));
        let another_generator = cached.is_some_and(|cached| generator.is_some_and(|g| g != cached));
        // A Visual Studio generator named by the profile or its preset, or a compiler path, already
        // says which installation to use.
        let picks_visual_studio = generator
            .or(config.extras.params.get(PRESET_GENERATOR).map(String::as_str))
            .is_some_and(|g| g.starts_with("Visual Studio"))
            || config.args.iter().any(|a| a.starts_with("-DCMAKE_C_COMPILER") || a.starts_with("-DCMAKE_CXX_COMPILER"));
        let another_installation = !picks_visual_studio
            && config.env.get("VSINSTALLDIR").is_some_and(|dir| toolchain::another_visual_studio(&cache, dir));
        if another_generator || another_installation {
            fs::remove_file(build.join("CMakeCache.txt"))?;
            let files = build.join("CMakeFiles");
            if files.is_dir() {
                fs::remove_dir_all(files)?;
            }
        }
        file_api::write_queries(&build)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn the_active_profile_names_the_build_directory_clangd_reads() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let profile = |name: &str, build_type: &str, build_dir: &str| CMakeProfile {
            name: name.into(),
            build_type: build_type.into(),
            build_dir: build_dir.into(),
            ..Default::default()
        };
        // Automatic discovery: no active profile.
        let mut settings = ide_core::settings::CMakeSettings::default();
        assert_eq!(active_build_dir(root, &settings, &[]), None);
        settings.profiles = Some(vec![profile("Debug", "Debug", ""), profile("Release", "Release", "out/release")]);
        assert_eq!(active_build_dir(root, &settings, &[]), Some(root.join("cmake-build-debug")));
        settings.active_profile = "Release".into();
        assert_eq!(active_build_dir(root, &settings, &[]), Some(root.join("out/release")));
        // An enabled preset: its binaryDir.
        fs::write(
            root.join("CMakePresets.json"),
            r#"{"version": 3, "configurePresets": [{"name": "dev", "binaryDir": "${sourceDir}/build/${presetName}"}]}"#,
        )
        .unwrap();
        let presets = ide_core::settings::CMakeSettings { enabled_presets: vec!["dev".into()], ..Default::default() };
        let dir = active_build_dir(root, &presets, &[]).unwrap();
        assert!(dir.ends_with("build/dev"), "{}", dir.display());
    }

    #[test]
    fn profiles_select_file_api_configuration_and_apply_target_options() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("CMakeLists.txt"), "project(app)").unwrap();
        let reply = root.path().join("output/.cmake/api/v1/reply");
        fs::create_dir_all(&reply).unwrap();
        let write = |name: &str, value: Value| fs::write(reply.join(name), value.to_string()).unwrap();
        write(
            "index-1.json",
            serde_json::json!({"objects":[{"kind":"codemodel","version":{"major":2},"jsonFile":"model.json"}]}),
        );
        write(
            "model.json",
            serde_json::json!({"paths":{"source":root.path()},"configurations":[
                {"name":"Debug","targets":[{"jsonFile":"debug.json"}]},
                {"name":"Release","targets":[{"jsonFile":"release.json"}]}
            ]}),
        );
        for name in ["debug", "release"] {
            write(
                &format!("{name}.json"),
                serde_json::json!({"name":"app","type":"EXECUTABLE","artifacts":[{"path":format!("{name}/app")}]}),
            );
        }
        let profile = CMakeProfile {
            name: "Production".into(),
            build_type: "Release".into(),
            build_dir: "output".into(),
            build_args: ["-j", "8", "--", "verbose=1"].map(String::from).into(),
            env: [("FOO".into(), "bar".into())].into(),
            ..Default::default()
        };
        let mut configs = Vec::new();
        detect(root.path(), Some(std::slice::from_ref(&profile)), &mut configs);
        let run = configs.iter().find(|c| c.kind == "cmake-application").unwrap();
        assert!(run.command.ends_with("release/app"));
        assert_eq!(run.env, profile.env);
        assert_eq!(configs.iter().filter(|c| c.kind == "cmake-application").count(), 1);
        let build = configs.iter().find(|c| c.id == run.extras.before_launch[0].target).unwrap();
        assert_eq!(
            build.args,
            ["--build", "output", "--target", "app", "--config", "Release", "-j", "8", "--", "verbose=1"]
        );
        assert_eq!(build.env, profile.env);
        assert_eq!(build.extras.before_launch[0].target, "cmake:profile:configure");
        fs::write(root.path().join("output/CMakeCache.txt"), "CMAKE_GENERATOR:INTERNAL=Ninja\n").unwrap();
        let mut configured = Vec::new();
        detect(root.path(), Some(std::slice::from_ref(&profile)), &mut configured);
        for id in ["cmake:profile:build", build.id.as_str()] {
            let build = configured.iter().find(|c| c.id == id).unwrap();
            assert!(build.extras.before_launch.is_empty(), "{id} should use CMake's automatic regeneration");
        }
        let configure = |configs: &[RunConfig]| configs.iter().find(|c| c.id == "cmake:profile:configure").cloned();
        assert!(!configure(&configured).unwrap().extras.params.contains_key(NEEDS_CONFIGURE));
        // Configured by another tool, without the File API queries: configure again to learn the targets.
        fs::remove_dir_all(root.path().join("output/.cmake")).unwrap();
        let mut unknown = Vec::new();
        detect(root.path(), Some(std::slice::from_ref(&profile)), &mut unknown);
        assert_eq!(configure(&unknown).unwrap().extras.params[NEEDS_CONFIGURE], "true");
        let all = unknown.iter().find(|c| c.id == "cmake:profile:build").unwrap();
        assert_eq!(all.extras.before_launch[0].target, "cmake:profile:configure");
    }

    #[test]
    fn build_dependencies_are_scoped_and_reject_cycles_or_executables() {
        let root = tempfile::tempdir().unwrap();
        let nested = root.path().join("nested");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("CMakeLists.txt"), "project(app)").unwrap();
        let configs = crate::detect(root.path());
        let build = configs.iter().find(|c| c.args.first().is_some_and(|a| a == "--build")).unwrap();
        assert_eq!(build.extras.before_launch[0].kind, "build");
        let ordered = build_configs(&configs, &build.id).unwrap();
        assert_eq!(ordered.len(), 2);
        assert_eq!(ordered[0].args[0], "-S");
        assert_eq!(ordered[1].args[0], "--build");
        assert_eq!(ordered[1].cwd, build.cwd);
        assert!(build_configs(&configs, "missing").is_err());
        let mut cycle = configs.clone();
        let configure = cycle.iter_mut().find(|c| c.id == ordered[0].id).unwrap();
        before(configure, &build.id);
        assert!(build_configs(&cycle, &build.id).is_err());
        for kind in ["native", "cmake-application", "shell"] {
            let mut invalid = build.clone();
            invalid.kind = kind.into();
            assert!(build_configs(&[invalid.clone()], &invalid.id).is_err());
        }
        let test = configs.iter().find(|c| c.command == "ctest").unwrap();
        assert!(build_configs(&configs, &test.id).is_err());
    }

    #[test]
    fn configurations_carry_the_profile_toolchain_for_launch() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("CMakeLists.txt"), "project(app)").unwrap();
        let profile = CMakeProfile { toolchain: "Visual Studio 2022".into(), ..Default::default() };
        let mut configs = Vec::new();
        detect(root.path(), Some(std::slice::from_ref(&profile)), &mut configs);
        assert!(!configs.is_empty());
        assert!(configs.iter().all(|c| c.extras.params.get("cmakeToolchain") == Some(&profile.toolchain)));
    }

    #[test]
    fn generator_change_clears_only_cmake_state_at_launch() {
        let root = tempfile::tempdir().unwrap();
        let build = root.path().join("cmake-build-debug");
        fs::create_dir_all(build.join("CMakeFiles")).unwrap();
        fs::write(build.join("CMakeCache.txt"), "CMAKE_GENERATOR:INTERNAL=Unix Makefiles\n").unwrap();
        fs::write(build.join("keep.txt"), "artifact").unwrap();
        fs::write(root.path().join("CMakeLists.txt"), "project(app)").unwrap();
        let mut configs = Vec::new();
        detect(root.path(), Some(&[CMakeProfile { generator: "Ninja".into(), ..Default::default() }]), &mut configs);
        assert!(build.join("CMakeCache.txt").exists());
        prepare(&configs[0], root.path()).unwrap();
        assert!(!build.join("CMakeCache.txt").exists());
        assert!(!build.join("CMakeFiles").exists());
        assert!(build.join("keep.txt").exists());
        for query in file_api::QUERIES {
            assert!(build.join(".cmake/api/v1/query/client-openidea").join(query).exists(), "{query}");
        }
    }

    #[test]
    fn choosing_another_visual_studio_configures_from_scratch() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("CMakeLists.txt"), "project(app)").unwrap();
        let build = root.path().join("cmake-build-debug");
        let cache = "CMAKE_GENERATOR:INTERNAL=Ninja\nCMAKE_CXX_COMPILER:FILEPATH=C:/VS/18/VC/Tools/MSVC/14.50/cl.exe\n";
        let mut configs = Vec::new();
        detect(root.path(), Some(&[CMakeProfile { generator: "Ninja".into(), ..Default::default() }]), &mut configs);
        let reset = |env: Option<&str>, arg: Option<&str>| {
            fs::create_dir_all(&build).unwrap();
            fs::write(build.join("CMakeCache.txt"), cache).unwrap();
            let mut config = configs[0].clone();
            config.env.extend(env.map(|dir| ("VSINSTALLDIR".to_owned(), dir.to_owned())));
            config.args.extend(arg.map(str::to_owned));
            prepare(&config, root.path()).unwrap();
            !build.join("CMakeCache.txt").exists()
        };
        assert!(reset(Some("C:\\VS\\2022\\"), None));
        assert!(!reset(Some("C:\\VS\\18\\"), None));
        assert!(!reset(None, None));
        assert!(!reset(Some("C:\\VS\\2022\\"), Some("-DCMAKE_CXX_COMPILER=C:/VS/18/VC/Tools/MSVC/14.50/cl.exe")));
    }

    #[test]
    fn preset_profiles_configure_build_and_test_with_their_presets() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("CMakeLists.txt"), "project(app)").unwrap();
        fs::write(
            root.path().join("CMakePresets.json"),
            serde_json::json!({"version": 6, "configurePresets": [
                {"name": "dev", "binaryDir": "${sourceDir}/out/dev", "cacheVariables": {"CMAKE_BUILD_TYPE": "Debug"}},
                {"name": "bare", "binaryDir": "out/bare"}],
                "buildPresets": [{"name": "dev-build", "configurePreset": "dev"}],
                "testPresets": [{"name": "dev-test", "configurePreset": "dev"}]})
            .to_string(),
        )
        .unwrap();
        file_api::tests::write_reply(
            &root.path().join("out/dev"),
            &[(
                "codemodel",
                2,
                "model.json",
                serde_json::json!({"paths": {"source": root.path()}, "configurations": [
                    {"name": "Debug", "targets": [{"jsonFile": "app.json"}]}]}),
            )],
            &[(
                "app.json",
                serde_json::json!({"id": "app", "name": "app", "type": "EXECUTABLE", "artifacts": [{"path": "app"}]}),
            )],
        );
        let mut settings = ide_core::settings::CMakeSettings {
            enabled_presets: vec!["dev".into(), "bare".into()],
            ..Default::default()
        };
        let detect_active = |settings: &ide_core::settings::CMakeSettings, toolchains: &[_]| {
            let profiles = presets::profiles(root.path(), settings, toolchains).unwrap();
            let mut configs = Vec::new();
            detect(root.path(), Some(&profiles), &mut configs);
            configs
        };
        let configs = detect_active(&settings, &[]);
        let find = |configs: &[RunConfig], id: &str| -> RunConfig {
            configs.iter().find(|c| c.id == id).unwrap_or_else(|| panic!("{id}")).clone()
        };
        let args = |id: &str| find(&configs, id).args;
        assert_eq!(args("cmake:profile:configure"), ["--preset", "dev", "-DCMAKE_EXPORT_COMPILE_COMMANDS=ON"]);
        assert_eq!(args("cmake:profile:build")[..3], ["--build", "--preset", "dev-build"]);
        assert_eq!(args("cmake:profile:test"), ["--preset", "dev-test", "--output-on-failure"]);
        assert_eq!(
            args("cmake:profile:target:app:build")[..5],
            ["--build", "--preset", "dev-build", "--target", "app"]
        );
        assert_eq!(find(&configs, "cmake:profile:target:app").extras.params["cmakeProfile"], "dev");
        // Only the active profile: no configuration of `bare` until it is switched to.
        assert!(configs.iter().all(|c| c.extras.params.get("cmakeProfile").is_some_and(|p| p == "dev")));
        let run = configs.iter().find(|c| c.kind == "cmake-application").unwrap();
        assert!(run.command.replace('\\', "/").ends_with("out/dev/app"));
        // Building a target still goes through the preset's configure first.
        let ordered = build_configs(&configs, "cmake:profile:build").unwrap();
        assert_eq!(ordered[0].args[0], "--preset");
        settings.active_profile = "bare".into();
        let toolchain = ide_core::settings::Toolchain {
            name: "Mine".into(),
            cmake: "/opt/cmake/bin/cmake".into(),
            debugger: "/opt/gdb".into(),
            ..Default::default()
        };
        let bare = detect_active(&settings, std::slice::from_ref(&toolchain));
        // The same ids for the other profile, so customizations follow the switch.
        assert_eq!(find(&bare, "cmake:profile:build").args[..4], ["--build", "out/bare", "--config", "Debug"]);
        assert_eq!(find(&bare, "cmake:profile:test").args[..2], ["--test-dir", "out/bare"]);
        // The toolchain's cmake, and the ctest next to it.
        assert_eq!(find(&bare, "cmake:profile:configure").command, "/opt/cmake/bin/cmake");
        let ctest = std::path::PathBuf::from(find(&bare, "cmake:profile:test").command);
        assert_eq!(ctest, toolchain::ctest_next_to(std::path::Path::new("/opt/cmake/bin/cmake")));
        prepare(&ordered[0], root.path()).unwrap();
        assert!(root.path().join("out/dev/.cmake/api/v1/query/client-openidea/codemodel-v2").is_file());
    }

    #[test]
    fn preset_targets_match_the_codemodel_configuration() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        fs::write(root.join("CMakeLists.txt"), "project(app)").unwrap();
        fs::write(
            root.join("CMakePresets.json"),
            r#"{"version":3,"configurePresets":[{"name":"dev","binaryDir":"out","cacheVariables":{"CMAKE_BUILD_TYPE":"Debug"}}]}"#,
        )
        .unwrap();
        let settings = ide_core::settings::CMakeSettings { enabled_presets: vec!["dev".into()], ..Default::default() };
        let profiles = presets::profiles(root, &settings, &[]).unwrap();
        assert_eq!(profiles[0].build_type, "Debug");

        for (names, expected) in [
            (&["Release", "debug"][..], Some("debug")),
            (&["debug", "DEBUG", "Debug"][..], Some("Debug")),
            (&["debug", "DEBUG"][..], None),
            (&["Release"][..], None),
            (&["Release", ""][..], Some("Debug")),
        ] {
            let configurations: Vec<_> = names
                .iter()
                .map(|name| serde_json::json!({"name": name, "targets": [{"jsonFile": "app.json"}]}))
                .collect();
            file_api::tests::write_reply(
                &root.join("out"),
                &[(
                    "codemodel",
                    2,
                    "model.json",
                    serde_json::json!({"paths": {"source": root}, "configurations": configurations}),
                )],
                &[(
                    "app.json",
                    serde_json::json!({"name": "app", "type": "EXECUTABLE", "artifacts": [{"path": "app"}]}),
                )],
            );
            let mut configs = Vec::new();
            detect(root, Some(&profiles), &mut configs);
            let target_ids: Vec<_> =
                configs.iter().filter(|c| c.id.starts_with("cmake:profile:target:")).map(|c| c.id.as_str()).collect();
            if let Some(expected) = expected {
                let id = "cmake:profile:target:app:build";
                assert_eq!(target_ids, [id, "cmake:profile:target:app"], "{names:?}");
                let build = configs.iter().find(|c| c.id == id).unwrap();
                assert_eq!(build.args[..6], ["--build", "out", "--target", "app", "--config", expected]);
            } else {
                assert!(target_ids.is_empty(), "{names:?}");
            }
        }
    }

    #[test]
    fn a_preset_build_outside_the_source_tree_lists_its_ninja_targets() {
        let root = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        fs::write(root.path().join("CMakeLists.txt"), "project(app)").unwrap();
        let include = external.path().join("toolchain.json");
        fs::write(
            &include,
            r#"{"version":6,"configurePresets":[{"name":"mingw","hidden":true,"generator":"Ninja","toolchainFile":"tc.cmake"}]}"#,
        )
        .unwrap();
        let binary = external.path().to_string_lossy().replace('\\', "/");
        let include = include.to_string_lossy().replace('\\', "/");
        fs::write(
            root.path().join("CMakePresets.json"),
            format!(
                r#"{{"version":6,"include":["{include}"],"configurePresets":[
                    {{"name":"common","hidden":true,"environment":{{"ENV_PROJECT_NAME":"app"}},
                      "binaryDir":"{binary}/$env{{ENV_PROJECT_NAME}}/${{presetName}}"}},
                    {{"name":"debug","inherits":["mingw","common"],"cacheVariables":{{"CMAKE_BUILD_TYPE":"Debug"}}}}
                ],"buildPresets":[{{"name":"debug","configurePreset":"debug"}}]}}"#
            ),
        )
        .unwrap();
        let build = external.path().join("app").join("debug");
        fs::create_dir_all(&build).unwrap();
        fs::write(
            build.join("CMakeCache.txt"),
            format!("CMAKE_HOME_DIRECTORY:INTERNAL={}\n", root.path().to_string_lossy().replace('\\', "/")),
        )
        .unwrap();
        let source = root.path().join("src").join("main.c");
        let encoded = source.to_string_lossy().replace('\\', "/").replace(':', "$:");
        fs::write(
            build.join("build.ninja"),
            format!(
                r#"# Configurations: Debug
CONFIGURATION = Debug
build src/main.c.obj: C_COMPILER__demo_Debug {encoded}
# Link build statements for EXECUTABLE target demo
build demo: C_EXECUTABLE_LINKER__demo_Debug src/main.c.obj
"#
            ),
        )
        .unwrap();
        let settings =
            ide_core::settings::CMakeSettings { enabled_presets: vec!["debug".into()], ..Default::default() };
        let profiles = presets::profiles(root.path(), &settings, &[]).unwrap();
        assert_eq!(profiles[0].name, "debug");
        assert!(profiles[0].build_dir.replace('\\', "/").ends_with("app/debug"), "{}", profiles[0].build_dir);
        assert_eq!(profiles[0].generator, "Ninja");
        assert_eq!(profiles[0].env["ENV_PROJECT_NAME"], "app");
        assert_eq!(profiles[0].preset.as_ref().unwrap().build.as_deref(), Some("debug"));
        let mut configs = Vec::new();
        detect(root.path(), Some(&profiles), &mut configs);
        let configure = configs.iter().find(|c| c.id == "cmake:profile:configure").unwrap();
        assert!(!configure.extras.params.contains_key(NEEDS_CONFIGURE));
        let run = configs.iter().find(|c| c.kind == "cmake-application").unwrap();
        assert_eq!(run.name, "demo");
        assert!(run.command.replace('\\', "/").ends_with("app/debug/demo"), "{}", run.command);
        assert!(run.extras.params["cmakeSources"].replace('\\', "/").ends_with("src/main.c"));
        let build_target = configs.iter().find(|c| c.id == "cmake:profile:target:demo:build").unwrap();
        assert_eq!(build_target.args[..5], ["--build", "--preset", "debug", "--target", "demo"]);
    }

    #[test]
    fn cache_variables_in_build_options_configure_instead_of_failing_the_build() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("CMakeLists.txt"), "project(app)").unwrap();
        let profile = CMakeProfile {
            build_args: ["-DDEBUG_IN_ONE_SDP_AGENT=0", "-j", "4", "-DCMAKE_TOOLCHAIN_FILE=/w/t.cmake"]
                .map(String::from)
                .into(),
            ..Default::default()
        };
        let mut configs = Vec::new();
        detect(root.path(), Some(std::slice::from_ref(&profile)), &mut configs);
        let args = |id: &str| configs.iter().find(|c| c.id == id).unwrap().args.clone();
        let configure = args("cmake:profile:configure");
        assert!(configure.contains(&"-DDEBUG_IN_ONE_SDP_AGENT=0".to_owned()), "{configure:?}");
        assert!(configure.contains(&"-DCMAKE_TOOLCHAIN_FILE=/w/t.cmake".to_owned()), "{configure:?}");
        // `cmake --build` rejects `-D`: it stays out of the build, which keeps its own options.
        let build = args("cmake:profile:build");
        assert!(!build.iter().any(|a| a.starts_with("-D")), "{build:?}");
        assert!(build.windows(2).any(|w| w == ["-j".to_owned(), "4".to_owned()]), "{build:?}");
    }

    #[test]
    fn the_default_build_type_passes_no_configuration() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("CMakeLists.txt"), "project(app)").unwrap();
        let profile = CMakeProfile { build_type: String::new(), ..Default::default() };
        let mut configs = Vec::new();
        detect(root.path(), Some(std::slice::from_ref(&profile)), &mut configs);
        let args = |id: &str| configs.iter().find(|c| c.id == id).unwrap().args.clone();
        assert!(args("cmake:profile:configure").contains(&"-DCMAKE_BUILD_TYPE=".to_owned()));
        assert_eq!(args("cmake:profile:build")[..2], ["--build", "cmake-build-default"]);
        assert!(!args("cmake:profile:build").contains(&"--config".to_owned()));
        assert_eq!(args("cmake:profile:test"), ["--test-dir", "cmake-build-default", "--output-on-failure"]);
    }

    #[test]
    fn libraries_and_custom_targets_get_only_build_configs() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("CMakeLists.txt"), "project(app)").unwrap();
        let build = root.path().join("build");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("CMakeCache.txt"), "").unwrap();
        let target = |name: &str, kind: &str| {
            (
                format!("{name}.json"),
                serde_json::json!({"id": name, "name": name, "type": kind, "artifacts": [{"path": name}]}),
            )
        };
        let targets = [
            target("app", "EXECUTABLE"),
            target("core", "STATIC_LIBRARY"),
            target("plugin", "MODULE_LIBRARY"),
            target("headers", "INTERFACE_LIBRARY"),
            (
                "fixtures.json".into(),
                serde_json::json!({"id": "fixtures", "name": "fixtures", "type": "INTERFACE_LIBRARY",
                    "sources": [{"path": "fixtures.hpp"}]}),
            ),
            (
                "app-tests.json".into(),
                serde_json::json!({"id": "app-tests", "name": "app-tests", "type": "EXECUTABLE",
                    "artifacts": [{"path": "app-tests"}], "link": {"commandFragments": [
                        {"role": "libraries", "fragment": "/deps/libgtest_main.a"}]}}),
            ),
            target("app_autogen", "UTILITY"),
            (
                "format.json".into(),
                serde_json::json!({"id": "format", "name": "format", "type": "UTILITY", "backtrace": 0,
                    "backtraceGraph": {"nodes": [{"command": 0}], "commands": ["add_custom_target"]}}),
            ),
            (
                "ZERO_CHECK.json".into(),
                serde_json::json!({"id": "z", "name": "ZERO_CHECK", "type": "EXECUTABLE", "isGeneratorProvided": true}),
            ),
        ];
        let references: Vec<_> = targets.iter().map(|(file, _)| serde_json::json!({ "jsonFile": file })).collect();
        let files: Vec<_> = targets.iter().map(|(file, value)| (file.as_str(), value.clone())).collect();
        file_api::tests::write_reply(
            &build,
            &[(
                "codemodel",
                2,
                "model.json",
                serde_json::json!({"paths": {"source": root.path()}, "configurations": [{"name": "Debug", "targets": references}]}),
            )],
            &files,
        );
        let mut configs = Vec::new();
        detect(root.path(), None, &mut configs);
        let builds: Vec<_> = configs
            .iter()
            .filter(|c| c.extras.params.contains_key("cmakeTargetKind"))
            .map(|c| c.name.as_str())
            .collect();
        assert_eq!(builds, ["Build app", "core", "plugin", "fixtures", "Build app-tests", "format"]);
        let runs: Vec<_> = configs.iter().filter(|c| c.kind == "cmake-application").map(|c| c.name.as_str()).collect();
        assert_eq!(runs, ["app", "app-tests"]);
        let tests = configs.iter().find(|c| c.name == "app-tests").unwrap();
        assert!(tests.is_test);
        assert_eq!(tests.extras.test_runner.as_deref(), Some("gtest"));
        let core = configs.iter().find(|c| c.name == "core").unwrap();
        assert_eq!(core.extras.params["cmakeTargetKind"], "STATIC_LIBRARY");
        assert_eq!(build_configs(&configs, &core.id).unwrap().last().unwrap().id, core.id);
        let format = configs.iter().find(|c| c.name == "format").unwrap();
        assert_eq!(
            build_configs(&configs, &format.id).unwrap().last().unwrap().args[..4],
            ["--build", "build", "--target", "format"]
        );
    }

    #[test]
    fn test_executables_are_recognised_by_the_headers_their_sources_include() {
        let root = tempfile::tempdir().unwrap();
        let write = |name: &str, text: &str| fs::write(root.path().join(name), text).unwrap();
        write("gt.cpp", "// tests\n#include <vector>\n#  include \"gtest/gtest.h\"\nTEST(A, B) {}\n");
        write("mock.cc", "#include <gmock/gmock.h>\n");
        write("c3.cpp", "#include <catch2/catch_test_macros.hpp>\n");
        write("c2.cpp", "#include \"catch2/catch.hpp\"\n");
        write("dt.cpp", "#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN\n#include \"doctest.h\" // single header\n");
        write("app.cpp", "#include <iostream>\nint main() {}\n");
        write("gtest.h", "#include <gtest/gtest.h>\n");
        let found = |sources: &[&str]| {
            test_framework(root.path(), &sources.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>())
        };
        assert_eq!(found(&["app.cpp", "gt.cpp"]), Some("gtest"));
        assert_eq!(found(&["mock.cc"]), Some("gtest"));
        assert_eq!(found(&["c3.cpp"]), Some("catch2"));
        assert_eq!(found(&["c2.cpp"]), None, "Catch2 v2 has no reporter the IDE reads");
        assert_eq!(found(&["dt.cpp"]), Some("doctest"));
        assert_eq!(found(&["app.cpp", "missing.cpp"]), None);
        assert_eq!(found(&["gtest.h"]), None, "headers are not compiled sources");
    }
}
