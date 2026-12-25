//! Toolchains (Settings › Build, Execution, Deployment › Toolchains) applied to CMake profiles,
//! as CLion does: the toolchain's compilers and build tool become cache variables of the
//! configure step, its `cmake` runs configure, build and CTest, a MinGW `bin` goes first on
//! `PATH`, and its debugger is the one C/C++ launches prefer. A Docker toolchain's paths are
//! the container's, so they are used as given and none is derived from this machine.

use ide_core::settings::{CMakeProfile, Toolchain, ToolchainKind};
use std::path::{Path, PathBuf};

/// The toolchain named `name`, else the default one (the first); `None` without toolchains,
/// which keeps everything from `PATH`.
pub fn find<'a>(toolchains: &'a [Toolchain], name: &str) -> Option<&'a Toolchain> {
    toolchains.iter().find(|t| !name.is_empty() && t.name == name).or_else(|| toolchains.first())
}

/// Whether `name` names a toolchain that no longer exists. Resolving such a name to the default
/// toolchain would build with another one, or on this machine, without a word: a profile whose
/// Docker toolchain was renamed or removed must say so instead.
pub fn missing(toolchains: &[Toolchain], name: &str) -> bool {
    !name.is_empty() && !toolchains.iter().any(|t| t.name == name)
}

fn exe(name: &str) -> String {
    if cfg!(windows) { format!("{name}.exe") } else { name.to_owned() }
}

/// What a toolchain contributes once its empty fields are filled from its kind.
#[derive(Debug, Default, PartialEq)]
pub struct Tools {
    pub cmake: Option<PathBuf>,
    pub c_compiler: Option<String>,
    pub cxx_compiler: Option<String>,
    pub build_tool: Option<String>,
    pub debugger: Option<PathBuf>,
    /// Put first on `PATH`.
    pub path: Option<PathBuf>,
}

pub fn tools(toolchain: &Toolchain) -> Tools {
    let given = |field: &str| Some(field.trim()).filter(|f| !f.is_empty()).map(String::from);
    let bin = (toolchain.kind == ToolchainKind::MinGw && !toolchain.path.trim().is_empty())
        .then(|| Path::new(toolchain.path.trim()).join("bin"));
    let from_bin = |name: &str| bin.as_ref().map(|b| b.join(exe(name)).to_string_lossy().into_owned());
    Tools {
        cmake: given(&toolchain.cmake).map(PathBuf::from),
        c_compiler: given(&toolchain.c_compiler).or_else(|| from_bin("gcc")),
        cxx_compiler: given(&toolchain.cxx_compiler).or_else(|| from_bin("g++")),
        build_tool: given(&toolchain.build_tool).or_else(|| from_bin("mingw32-make")),
        debugger: given(&toolchain.debugger).or_else(|| from_bin("gdb")).map(PathBuf::from),
        path: bin,
    }
}

fn is_ninja(tool: &str) -> bool {
    tool_name(tool) == "ninja" || tool_name(tool) == "ninja-build"
}

fn tool_name(tool: &str) -> String {
    let name = tool.rsplit(['/', '\\']).next().unwrap_or_default().to_ascii_lowercase();
    name.strip_suffix(".exe").unwrap_or(&name).to_owned()
}

/// The generator a build tool of a container needs, when the profile leaves the choice to the
/// IDE: CMake would take the image's default, which may not be that tool.
fn generator_of(tool: &str) -> Option<&'static str> {
    if is_ninja(tool) {
        Some("Ninja")
    } else if drives("Unix Makefiles", tool) {
        Some("Unix Makefiles")
    } else {
        None
    }
}

/// Whether the chosen generator is known to use this tool.
fn drives(generator: &str, tool: &str) -> bool {
    match generator.trim() {
        "Ninja" | "Ninja Multi-Config" => is_ninja(tool),
        "Unix Makefiles" | "MSYS Makefiles" => matches!(tool_name(tool).as_str(), "make" | "gmake"),
        "MinGW Makefiles" => tool_name(tool) == "mingw32-make",
        "NMake Makefiles" => tool_name(tool) == "nmake",
        "NMake Makefiles JOM" => tool_name(tool) == "jom",
        _ => false,
    }
}

/// Folds `toolchain` into `profile`: cache variables the profile does not already set (by its
/// CMake options or its preset), the generator a MinGW build tool needs, `PATH`, and the
/// programs to run. A Docker toolchain names paths inside its image: they are used as typed,
/// and nothing is derived from this machine's directories.
pub fn apply(profile: &mut CMakeProfile, toolchain: &Toolchain) {
    let in_container = toolchain.kind == ToolchainKind::Docker;
    let tools = tools(toolchain);
    profile.container = in_container;
    let explicit_generator = profile.cmake_args.iter().enumerate().rev().find_map(|(index, arg)| {
        arg.strip_prefix("-G").map(|value| {
            if value.is_empty() { profile.cmake_args.get(index + 1).map_or("", String::as_str) } else { value }
        })
    });
    // CMake might choose Visual Studio or NMake on Windows, so name the toolchain's generator
    // when the profile leaves that choice to the IDE. With a Visual Studio toolchain CMake would
    // pick the Visual Studio generator, which writes no compile_commands.json for code insight;
    // vcvarsall puts nmake (and Visual Studio's Ninja) on PATH.
    if matches!(toolchain.kind, ToolchainKind::MinGw | ToolchainKind::VisualStudio)
        && profile.preset.is_none()
        && profile.generator.trim().is_empty()
        && explicit_generator.is_none()
    {
        let ninja = tools.build_tool.as_deref().is_some_and(is_ninja);
        profile.generator = match (ninja, toolchain.kind == ToolchainKind::MinGw) {
            (true, _) => "Ninja",
            (false, true) => "MinGW Makefiles",
            (false, false) => "NMake Makefiles",
        }
        .into();
    }
    // A container's generator follows its build tool the same way; an image without one keeps
    // CMake's own choice.
    if in_container
        && profile.preset.is_none()
        && profile.generator.trim().is_empty()
        && explicit_generator.is_none()
        && let Some(tool) = tools.build_tool.as_deref()
        && let Some(generator) = generator_of(tool)
    {
        profile.generator = generator.into();
    }
    let generator = explicit_generator.unwrap_or(&profile.generator);
    let preset = profile.preset.as_ref();
    let sets = |name: &str| {
        profile.cmake_args.iter().any(|a| {
            a.strip_prefix("-D")
                .is_some_and(|d| d.starts_with(&format!("{name}=")) || d.starts_with(&format!("{name}:")))
        }) || preset.is_some_and(|p| p.cache_variables.iter().any(|v| v == name))
    };
    // A toolchain file picks the compilers and the build tool.
    let toolchain_file = sets("CMAKE_TOOLCHAIN_FILE") || preset.is_some_and(|p| p.toolchain_file);
    let fits = |name: &str, value: &str| match name {
        "CMAKE_MAKE_PROGRAM" => drives(generator, value),
        _ => true,
    };
    let defines: Vec<String> = [
        ("CMAKE_C_COMPILER", &tools.c_compiler),
        ("CMAKE_CXX_COMPILER", &tools.cxx_compiler),
        ("CMAKE_MAKE_PROGRAM", &tools.build_tool),
    ]
    .into_iter()
    .filter(|(name, value)| !toolchain_file && !sets(name) && value.as_deref().is_some_and(|v| fits(name, v)))
    .filter_map(|(name, value)| Some(format!("-D{name}={}", value.as_ref()?)))
    .collect();
    profile.cmake_args.splice(0..0, defines);
    if let Some(dir) = tools.path {
        let inherited = profile.env.get("PATH").cloned().or_else(|| std::env::var("PATH").ok()).unwrap_or_default();
        let joined = std::env::join_paths(std::iter::once(dir).chain(std::env::split_paths(&inherited)))
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or(inherited);
        profile.env.insert("PATH".into(), joined);
    }
    profile.cmake_program = tools.cmake;
    // A host debugger cannot read the container's binaries, and nothing debugs in it yet.
    profile.debugger = if in_container { None } else { tools.debugger };
}

/// The Visual Studio generator of the release whose environment (`VisualStudioVersion`) is set up.
/// Without `-G` or a preset's generator CMake takes the newest Visual Studio installed, whichever
/// one the toolchain names; `CMAKE_GENERATOR` changes that default and nothing else.
pub fn visual_studio_generator(version: &str) -> Option<&'static str> {
    match version.split('.').next()? {
        "15" => Some("Visual Studio 15 2017"),
        "16" => Some("Visual Studio 16 2019"),
        "17" => Some("Visual Studio 17 2022"),
        "18" => Some("Visual Studio 18 2026"),
        _ => None,
    }
}

/// Whether a build directory was configured with another Visual Studio installation than
/// `installation` (`VSINSTALLDIR`): CMake keeps the compiler and instance of its first
/// configure, so a toolchain chosen later would change nothing.
pub(super) fn another_visual_studio(cache: &str, installation: &str) -> bool {
    let normalized = |path: &str| path.trim().replace('\\', "/").trim_end_matches('/').to_lowercase();
    let installation = normalized(installation);
    !installation.is_empty()
        && cache.lines().filter_map(|line| line.split_once('=')).any(|(name, value)| {
            let value = normalized(value);
            match name.split(':').next().unwrap_or_default() {
                // `<path>[,version=<v>]`
                "CMAKE_GENERATOR_INSTANCE" => {
                    let instance = value.split(',').next().unwrap_or_default();
                    !instance.is_empty() && instance.trim_end_matches('/') != installation
                }
                "CMAKE_C_COMPILER" | "CMAKE_CXX_COMPILER" => {
                    value.contains("/vc/tools/msvc/") && !value.starts_with(&format!("{installation}/"))
                }
                _ => false,
            }
        })
}

/// The executables a toolchain check looks up on `PATH` for each field the toolchain leaves
/// empty, in order: what CMake itself would most likely pick.
pub const FALLBACKS: [(&str, &[&str]); 5] = [
    ("cmake", &["cmake"]),
    ("buildTool", &["ninja", "make", "mingw32-make"]),
    ("cCompiler", &["cc", "gcc", "clang"]),
    ("cxxCompiler", &["c++", "g++", "clang++"]),
    ("debugger", &["gdb", "lldb-dap"]),
];

/// The Visual Studio equivalents of [`FALLBACKS`]: MSVC uses `cl` for both languages and
/// `nmake` when no Ninja is on `PATH`; its debugger integration is not part of this support.
pub const VISUAL_STUDIO_FALLBACKS: [(&str, &[&str]); 5] = [
    ("cmake", &["cmake"]),
    ("buildTool", &["ninja", "nmake", "jom"]),
    ("cCompiler", &["cl"]),
    ("cxxCompiler", &["cl"]),
    ("debugger", &["lldb-dap"]),
];

/// MinGW and MSYS2 installs in their usual places (Windows only): directories holding
/// `bin/gcc.exe`, MSYS2's environments first.
pub fn detect_mingw() -> Vec<PathBuf> {
    if !cfg!(windows) {
        return Vec::new();
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    let drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
    let root = PathBuf::from(format!("{drive}\\"));
    for msys in [root.join("msys64"), root.join("msys2")] {
        candidates.extend(["ucrt64", "mingw64", "clang64", "mingw32"].map(|env| msys.join(env)));
    }
    candidates.extend([root.join("mingw64"), root.join("MinGW"), root.join("mingw32")]);
    if let Some(home) = std::env::var_os("USERPROFILE").map(PathBuf::from) {
        candidates.push(home.join("scoop").join("apps").join("mingw").join("current"));
    }
    if let Some(data) = std::env::var_os("ProgramData").map(PathBuf::from) {
        candidates
            .push(data.join("chocolatey").join("lib").join("mingw").join("tools").join("install").join("mingw64"));
    }
    for programs in ["ProgramFiles", "ProgramFiles(x86)"].iter().filter_map(std::env::var_os).map(PathBuf::from) {
        // mingw-w64 installers: Program Files\mingw-w64\<version>\mingw64
        if let Ok(versions) = std::fs::read_dir(programs.join("mingw-w64")) {
            candidates.extend(versions.flatten().map(|v| v.path().join("mingw64")));
        }
    }
    let mut found: Vec<PathBuf> = Vec::new();
    for dir in candidates {
        if dir.join("bin").join("gcc.exe").is_file() && !found.contains(&dir) {
            found.push(dir);
        }
    }
    found
}

/// `ctest` next to the toolchain's `cmake`, named as the toolchain's own machine names it
/// (see [`container_ctest_next_to`] for a container).
pub fn ctest_next_to(cmake: &Path) -> PathBuf {
    cmake.with_file_name(exe("ctest"))
}

/// `ctest` next to a container toolchain's `cmake`: the image names it, whatever this machine's
/// executable suffix is.
pub fn container_ctest_next_to(cmake: &Path) -> PathBuf {
    cmake.with_file_name("ctest")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cache_of_another_visual_studio_is_recognized() {
        let vs2022 = r"C:\Program Files\Microsoft Visual Studio\2022\Community\";
        let compiler = |year: &str| {
            format!(
                "CMAKE_CXX_COMPILER:FILEPATH=C:/Program Files/Microsoft Visual Studio/{year}/Community/VC/Tools/MSVC/14/bin/Hostx64/x64/cl.exe"
            )
        };
        assert!(another_visual_studio(&compiler("18"), vs2022));
        assert!(!another_visual_studio(&compiler("2022"), vs2022));
        assert!(!another_visual_studio(&compiler("18"), ""));
        assert!(!another_visual_studio("CMAKE_CXX_COMPILER:FILEPATH=C:/LLVM/bin/clang-cl.exe", vs2022));
        let instance = |dir: &str| format!("CMAKE_GENERATOR_INSTANCE:INTERNAL={dir}");
        assert!(another_visual_studio(&instance("C:/Program Files/Microsoft Visual Studio/18/Community"), vs2022));
        assert!(!another_visual_studio(&instance("C:/Program Files/Microsoft Visual Studio/2022/Community"), vs2022));
        assert!(!another_visual_studio(&instance(""), vs2022));
        assert_eq!(visual_studio_generator("17.0"), Some("Visual Studio 17 2022"));
        assert_eq!(visual_studio_generator("99.0"), None);
    }

    fn mingw() -> Toolchain {
        Toolchain { name: "MinGW".into(), kind: ToolchainKind::MinGw, path: "/opt/mingw".into(), ..Default::default() }
    }

    #[test]
    fn finds_by_name_else_the_default() {
        let list = [Toolchain { name: "A".into(), ..Default::default() }, mingw()];
        assert_eq!(find(&list, "MinGW").unwrap().name, "MinGW");
        assert_eq!(find(&list, "").unwrap().name, "A");
        assert_eq!(find(&list, "gone").unwrap().name, "A");
        assert!(find(&[], "A").is_none());
        // The fallback above is for a profile that names no toolchain; a name that is gone is
        // told apart, so the launch can say so instead of building with the first toolchain.
        assert!(missing(&list, "gone"));
        assert!(!missing(&list, "MinGW"));
        assert!(!missing(&list, ""), "no name means the default toolchain");
        assert!(missing(&[], "A"));
    }

    #[test]
    fn mingw_fills_compilers_make_generator_path_and_gdb() {
        let mut profile = CMakeProfile {
            cmake_args: vec!["-DCMAKE_CXX_COMPILER=clang++".into()],
            env: [("PATH".into(), "/usr/bin".into())].into(),
            ..Default::default()
        };
        apply(&mut profile, &mingw());
        let bin = Path::new("/opt/mingw").join("bin");
        let at = |name: &str| bin.join(exe(name)).to_string_lossy().into_owned();
        assert_eq!(
            profile.cmake_args,
            [
                format!("-DCMAKE_C_COMPILER={}", at("gcc")),
                format!("-DCMAKE_MAKE_PROGRAM={}", at("mingw32-make")),
                // The profile's own option wins over the toolchain's.
                "-DCMAKE_CXX_COMPILER=clang++".into(),
            ]
        );
        assert_eq!(profile.generator, "MinGW Makefiles");
        assert_eq!(std::env::split_paths(&profile.env["PATH"]).next(), Some(bin.clone()));
        assert_eq!(profile.debugger, Some(bin.join(exe("gdb"))));
        assert!(profile.cmake_program.is_none());
    }

    fn docker() -> Toolchain {
        Toolchain {
            name: "Ubuntu".into(),
            kind: ToolchainKind::Docker,
            image: "ubuntu:24.04".into(),
            cmake: "cmake".into(),
            build_tool: "ninja".into(),
            c_compiler: "gcc".into(),
            ..Default::default()
        }
    }

    #[test]
    fn a_docker_toolchain_names_its_image_tools_and_derives_nothing_from_this_machine() {
        let mut profile = CMakeProfile { env: [("PATH".into(), "/usr/bin".into())].into(), ..Default::default() };
        apply(&mut profile, &docker());
        // Bare names: the container resolves them, this machine's paths mean nothing there.
        assert_eq!(profile.cmake_args, ["-DCMAKE_C_COMPILER=gcc", "-DCMAKE_MAKE_PROGRAM=ninja"]);
        // CMake's default in the image is not the tool's: it is named, as for MinGW.
        assert_eq!(profile.generator, "Ninja");
        // The configurations of this profile run in its container, named as its image names them.
        assert!(profile.container);
        assert_eq!(container_ctest_next_to(Path::new("/usr/bin/cmake")), Path::new("/usr/bin/ctest"));
        assert_eq!(profile.cmake_program.as_deref(), Some(Path::new("cmake")));
        // The host's PATH is left to the host; the image's own finds its tools.
        assert_eq!(profile.env["PATH"], "/usr/bin");
        assert!(profile.debugger.is_none(), "a host debugger cannot read the container's binaries");
    }

    #[test]
    fn visual_studio_names_a_generator_that_writes_a_compilation_database() {
        let vs = Toolchain { name: "VS".into(), kind: ToolchainKind::VisualStudio, ..Default::default() };
        let mut profile = CMakeProfile::default();
        apply(&mut profile, &vs);
        assert_eq!(profile.generator, "NMake Makefiles");

        let ninja = Toolchain { build_tool: "ninja".into(), ..vs.clone() };
        let mut profile = CMakeProfile::default();
        apply(&mut profile, &ninja);
        assert_eq!(profile.generator, "Ninja");

        // A generator the profile, its options or its preset chose stays.
        let mut chosen = CMakeProfile { generator: "Visual Studio 17 2022".into(), ..Default::default() };
        apply(&mut chosen, &vs);
        assert_eq!(chosen.generator, "Visual Studio 17 2022");
        let mut option = CMakeProfile { cmake_args: vec!["-G".into(), "Ninja".into()], ..Default::default() };
        apply(&mut option, &vs);
        assert!(option.generator.is_empty());
        let mut preset = CMakeProfile { preset: Some(Default::default()), ..Default::default() };
        apply(&mut preset, &vs);
        assert!(preset.generator.is_empty());
    }

    #[test]
    fn system_uses_given_paths_and_keeps_presets_and_generators() {
        let system = Toolchain {
            name: "Custom".into(),
            cmake: "/opt/cmake/bin/cmake".into(),
            build_tool: "/usr/bin/ninja".into(),
            debugger: "/usr/bin/gdb".into(),
            ..Default::default()
        };
        let mut profile = CMakeProfile { generator: "Ninja".into(), ..Default::default() };
        apply(&mut profile, &system);
        assert_eq!(profile.cmake_args, ["-DCMAKE_MAKE_PROGRAM=/usr/bin/ninja"]);
        assert_eq!(profile.cmake_program.as_deref(), Some(Path::new("/opt/cmake/bin/cmake")));
        assert!(!profile.env.contains_key("PATH"));
        assert_eq!(ctest_next_to(Path::new("/opt/cmake/bin/cmake")), Path::new("/opt/cmake/bin").join(exe("ctest")));
        let mut preset = CMakeProfile { preset: Some(Default::default()), ..Default::default() };
        apply(&mut preset, &mingw());
        assert!(preset.generator.is_empty(), "a preset names its own generator");
        let mut ninja = CMakeProfile::default();
        apply(&mut ninja, &Toolchain { build_tool: "C:/tools/ninja.exe".into(), ..mingw() });
        assert_eq!(ninja.generator, "Ninja");
    }
}
