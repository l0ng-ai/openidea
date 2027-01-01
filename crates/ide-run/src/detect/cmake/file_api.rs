//! Typed reader for the CMake File API reply of one build directory.
//!
//! The IDE writes its queries (see [`write_queries`]) before every configure, and CMake answers
//! in `<build>/.cmake/api/v1/reply`. Reading never fails: a missing, stale or malformed reply
//! simply yields `None` or empty collections, because detection must keep working on projects
//! that were never configured.

use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use ide_core::cmake_file_api::REPLY;
/// Objects the IDE asks for: targets (codemodel), cache variables (Qt detection reads
/// `Qt6_DIR`/`CMAKE_PREFIX_PATH`), compilers (toolchains) and the CMake input files.
pub use ide_core::cmake_file_api::{QUERIES, write_queries};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetKind {
    Executable,
    StaticLibrary,
    SharedLibrary,
    ModuleLibrary,
    ObjectLibrary,
    InterfaceLibrary,
    Utility,
}

impl TargetKind {
    pub(crate) fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "EXECUTABLE" => Self::Executable,
            "STATIC_LIBRARY" => Self::StaticLibrary,
            "SHARED_LIBRARY" => Self::SharedLibrary,
            "MODULE_LIBRARY" => Self::ModuleLibrary,
            "OBJECT_LIBRARY" => Self::ObjectLibrary,
            "INTERFACE_LIBRARY" => Self::InterfaceLibrary,
            "UTILITY" => Self::Utility,
            _ => return None,
        })
    }

    /// CMake's own name for the type (`EXECUTABLE`, `STATIC_LIBRARY`…), as the File API spells it.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Executable => "EXECUTABLE",
            Self::StaticLibrary => "STATIC_LIBRARY",
            Self::SharedLibrary => "SHARED_LIBRARY",
            Self::ModuleLibrary => "MODULE_LIBRARY",
            Self::ObjectLibrary => "OBJECT_LIBRARY",
            Self::InterfaceLibrary => "INTERFACE_LIBRARY",
            Self::Utility => "UTILITY",
        }
    }

    /// Libraries that produce something when built. Interface libraries have nothing to build.
    pub fn is_buildable_library(self) -> bool {
        matches!(self, Self::StaticLibrary | Self::SharedLibrary | Self::ModuleLibrary | Self::ObjectLibrary)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CompileGroup {
    pub language: String,
    pub includes: Vec<PathBuf>,
    pub defines: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    /// Unique within a configuration; what `dependencies` refer to.
    pub id: String,
    pub name: String,
    pub kind: TargetKind,
    /// Paths relative to the build directory (or absolute), as CMake reports them.
    pub artifacts: Vec<String>,
    /// Paths relative to the source root (or absolute), as CMake reports them.
    pub sources: Vec<String>,
    pub dependencies: Vec<String>,
    pub compile_groups: Vec<CompileGroup>,
    /// Targets CMake adds by itself, such as `ZERO_CHECK` and `ALL_BUILD` with Visual Studio.
    pub generator_provided: bool,
    /// Utility declared with add_custom_target, rather than a generator helper.
    pub custom_target: bool,
    /// Also identifies GoogleTest executables that include the framework through project headers.
    pub links_gtest: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Configuration {
    /// Empty for single-config generators that were configured without `CMAKE_BUILD_TYPE`.
    pub name: String,
    pub targets: Vec<Target>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CodeModel {
    /// The source directory recorded at configure time.
    pub source: Option<PathBuf>,
    pub configurations: Vec<Configuration>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Toolchain {
    pub language: String,
    pub compiler: Option<PathBuf>,
    pub id: Option<String>,
    pub version: Option<String>,
}

/// The newest reply of one build directory.
pub struct Reply {
    dir: PathBuf,
    index: Value,
}

/// The latest reply index of `build`, if CMake ever answered there.
pub fn read(build: &Path) -> Option<Reply> {
    let dir = build.join(REPLY);
    // Index names embed a timestamp, so the lexicographically greatest one is the newest.
    let index = fs::read_dir(&dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            let name = p.file_name().unwrap_or_default().to_string_lossy();
            name.starts_with("index-") && name.ends_with(".json")
        })
        .max()?;
    Some(Reply { index: json(&index)?, dir })
}

fn json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn strings(values: &Value, key: &str) -> Vec<String> {
    values.as_array().into_iter().flatten().filter_map(|v| v[key].as_str().map(String::from)).collect()
}

impl Reply {
    fn file(&self, name: &str) -> Option<Value> {
        // File API references are file names, never paths outside the reply directory.
        (Path::new(name).components().count() == 1).then(|| json(&self.dir.join(name))).flatten()
    }

    fn object(&self, kind: &str, major: u64) -> Option<Value> {
        let reference =
            self.index["objects"].as_array()?.iter().find(|o| o["kind"] == kind && o["version"]["major"] == major)?;
        self.file(reference["jsonFile"].as_str()?)
    }

    pub fn codemodel(&self) -> Option<CodeModel> {
        let model = self.object("codemodel", 2)?;
        let configurations = model["configurations"]
            .as_array()?
            .iter()
            .map(|configuration| Configuration {
                name: configuration["name"].as_str().unwrap_or_default().into(),
                targets: configuration["targets"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|t| self.target(t["jsonFile"].as_str()?))
                    .collect(),
            })
            .collect();
        Some(CodeModel { source: model["paths"]["source"].as_str().map(PathBuf::from), configurations })
    }

    fn target(&self, file: &str) -> Option<Target> {
        let target = self.file(file)?;
        let sources = target["sources"].as_array().map(Vec::as_slice).unwrap_or_default();
        let kind = TargetKind::parse(target["type"].as_str()?)?;
        let custom_target = kind == TargetKind::Utility
            && target["backtrace"].as_u64().is_some_and(|index| {
                let graph = &target["backtraceGraph"];
                graph["nodes"][index as usize]["command"]
                    .as_u64()
                    .is_some_and(|command| graph["commands"][command as usize].as_str() == Some("add_custom_target"))
            });
        let links_gtest = kind == TargetKind::Executable
            && target["link"]["commandFragments"].as_array().into_iter().flatten().any(|fragment| {
                if fragment["role"].as_str() != Some("libraries") {
                    return false;
                }
                let path = fragment["fragment"].as_str().unwrap_or_default().trim_matches(['"', '\'']);
                let file = path.rsplit(['/', '\\']).next().unwrap_or_default();
                let library = file.trim_start_matches("-l").trim_start_matches("lib").split('.').next();
                matches!(library, Some("gtest" | "gtest_main" | "gmock" | "gmock_main"))
            });
        Some(Target {
            id: target["id"].as_str().unwrap_or_default().into(),
            name: target["name"].as_str()?.into(),
            kind,
            artifacts: strings(&target["artifacts"], "path"),
            sources: sources.iter().filter_map(|s| s["path"].as_str().map(String::from)).collect(),
            dependencies: strings(&target["dependencies"], "id"),
            compile_groups: target["compileGroups"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|group| CompileGroup {
                    language: group["language"].as_str().unwrap_or_default().into(),
                    includes: strings(&group["includes"], "path").into_iter().map(PathBuf::from).collect(),
                    defines: strings(&group["defines"], "define"),
                })
                .collect(),
            generator_provided: target["isGeneratorProvided"].as_bool().unwrap_or(false),
            custom_target,
            links_gtest,
        })
    }

    /// Cache variables by name, with their values as CMake stores them (lists stay `;`-joined).
    pub fn cache(&self) -> BTreeMap<String, String> {
        let Some(cache) = self.object("cache", 2) else { return BTreeMap::new() };
        cache["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| Some((e["name"].as_str()?.into(), e["value"].as_str()?.into())))
            .collect()
    }

    pub fn toolchains(&self) -> Vec<Toolchain> {
        let Some(toolchains) = self.object("toolchains", 1) else { return Vec::new() };
        toolchains["toolchains"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|t| {
                let compiler = &t["compiler"];
                Some(Toolchain {
                    language: t["language"].as_str()?.into(),
                    compiler: compiler["path"].as_str().map(PathBuf::from),
                    id: compiler["id"].as_str().map(String::from),
                    version: compiler["version"].as_str().map(String::from),
                })
            })
            .collect()
    }

    /// The project's own CMake inputs (CMakeLists.txt, included `.cmake` files), relative to
    /// the source root or absolute; generated and external files (CMake's modules) are skipped.
    pub fn cmake_files(&self) -> Vec<String> {
        let Some(files) = self.object("cmakeFiles", 1) else { return Vec::new() };
        files["inputs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|i| !i["isGenerated"].as_bool().unwrap_or(false) && !i["isExternal"].as_bool().unwrap_or(false))
            .filter_map(|i| i["path"].as_str().map(String::from))
            .collect()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    /// Writes a reply with an index pointing at `objects` (`(kind, major, file, value)`) and any
    /// extra files, as CMake would.
    pub(crate) fn write_reply(build: &Path, objects: &[(&str, u64, &str, Value)], files: &[(&str, Value)]) {
        let reply = build.join(REPLY);
        fs::create_dir_all(&reply).unwrap();
        let index: Vec<_> = objects
            .iter()
            .map(|(kind, major, file, _)| json!({"kind": kind, "version": {"major": major}, "jsonFile": file}))
            .collect();
        fs::write(reply.join("index-1.json"), json!({ "objects": index }).to_string()).unwrap();
        for (_, _, file, value) in objects {
            fs::write(reply.join(file), value.to_string()).unwrap();
        }
        for (file, value) in files {
            fs::write(reply.join(file), value.to_string()).unwrap();
        }
    }

    #[test]
    fn reads_targets_cache_toolchains_and_inputs() {
        let build = tempfile::tempdir().unwrap();
        write_reply(
            build.path(),
            &[
                (
                    "codemodel",
                    2,
                    "model.json",
                    json!({"paths": {"source": "/src"}, "configurations": [{"name": "Debug", "targets": [
                        {"jsonFile": "app.json"}, {"jsonFile": "core.json"}, {"jsonFile": "../escape.json"},
                        {"jsonFile": "weird.json"}
                    ]}]}),
                ),
                (
                    "cache",
                    2,
                    "cache.json",
                    json!({"entries": [{"name": "Qt6_DIR", "value": "C:/Qt/6.8.0/msvc2022_64/lib/cmake/Qt6"}]}),
                ),
                (
                    "toolchains",
                    1,
                    "toolchains.json",
                    json!({"toolchains": [{"language": "CXX", "compiler": {"path": "/usr/bin/c++", "id": "GNU", "version": "14.2"}}]}),
                ),
                (
                    "cmakeFiles",
                    1,
                    "files.json",
                    json!({"inputs": [
                        {"path": "CMakeLists.txt"}, {"path": "/usr/share/cmake/Modules/X.cmake", "isExternal": true},
                        {"path": "build/gen.cmake", "isGenerated": true}, {"path": "cmake/deps.cmake"}
                    ]}),
                ),
            ],
            &[
                (
                    "app.json",
                    json!({"id": "app::@1", "name": "app", "type": "EXECUTABLE", "artifacts": [{"path": "app"}],
                        "sources": [{"path": "main.cpp"}], "dependencies": [{"id": "core::@1"}],
                        "compileGroups": [{"language": "CXX", "includes": [{"path": "/src/include"}],
                            "defines": [{"define": "QT_CORE_LIB"}]}]}),
                ),
                ("core.json", json!({"id": "core::@1", "name": "core", "type": "STATIC_LIBRARY"})),
                ("weird.json", json!({"id": "w", "name": "w", "type": "SOMETHING_NEW"})),
            ],
        );
        let reply = read(build.path()).unwrap();
        let model = reply.codemodel().unwrap();
        assert_eq!(model.source.as_deref(), Some(Path::new("/src")));
        let targets = &model.configurations[0].targets;
        // The escaping reference and the unknown target type are dropped.
        assert_eq!(targets.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), ["app", "core"]);
        assert_eq!(targets[0].kind, TargetKind::Executable);
        assert_eq!(targets[0].dependencies, ["core::@1"]);
        assert_eq!(targets[0].compile_groups[0].includes, [PathBuf::from("/src/include")]);
        assert_eq!(targets[0].compile_groups[0].defines, ["QT_CORE_LIB"]);
        assert!(targets[1].kind.is_buildable_library());
        assert_eq!(reply.cache()["Qt6_DIR"], "C:/Qt/6.8.0/msvc2022_64/lib/cmake/Qt6");
        assert_eq!(reply.toolchains()[0].id.as_deref(), Some("GNU"));
        assert_eq!(reply.cmake_files(), ["CMakeLists.txt", "cmake/deps.cmake"]);
    }

    #[test]
    fn missing_or_partial_replies_are_empty() {
        let build = tempfile::tempdir().unwrap();
        assert!(read(build.path()).is_none());
        write_reply(build.path(), &[], &[]);
        let reply = read(build.path()).unwrap();
        assert!(reply.codemodel().is_none());
        assert!(reply.cache().is_empty());
        assert!(reply.toolchains().is_empty());
        assert!(reply.cmake_files().is_empty());
    }

    #[test]
    fn queries_cover_every_object_read() {
        let build = tempfile::tempdir().unwrap();
        write_queries(build.path()).unwrap();
        for name in QUERIES {
            assert!(build.path().join(".cmake/api/v1/query/client-openidea").join(name).is_file(), "{name}");
        }
    }
}
