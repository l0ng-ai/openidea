//! `CMakePresets.json` / `CMakeUserPresets.json` turned into CMake profiles.
//!
//! Each visible configure preset whose condition holds becomes a [`CMakeProfile`] carrying a
//! [`CMakePresetRef`], so run-configuration detection and Build Project handle presets with
//! the profile code they already have: `cmake --preset`, `cmake --build --preset` and
//! `ctest --preset` replace the explicit options, and the File API is read from the preset's
//! binary directory.
//!
//! The IDE resolves only what it needs to place the build (binary directory, build type,
//! environment, which build/test preset goes with which configure preset); CMake itself still
//! evaluates the presets when it runs.

use super::toolchain;
use ide_core::settings::{CMakePresetRef, CMakeProfile, CMakeSettings, Toolchain};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

const PROJECT: &str = "CMakePresets.json";
const USER: &str = "CMakeUserPresets.json";
/// Fields `inherits` never copies.
const NOT_INHERITED: [&str; 5] = ["name", "hidden", "inherits", "description", "displayName"];
/// Object fields merged key by key, the inheriting preset's entries winning.
const MERGED: [&str; 2] = ["cacheVariables", "environment"];

/// Every profile Settings › CMake lists: the explicit ones, then one per usable configure preset
/// of `root`, enabled when `enabled_presets` names it. A broken presets file is logged and lists
/// no preset: detection never fails.
pub fn listed(root: &Path, settings: &CMakeSettings) -> Vec<CMakeProfile> {
    let mut out = settings.profiles.clone().unwrap_or_default();
    if !settings.ignore_presets {
        match load(root) {
            Ok(presets) => out.extend(presets.into_iter().map(|mut p| {
                p.enabled = settings.enabled_presets.iter().any(|e| Some(e) == p.preset.as_ref().map(|r| &r.configure));
                p
            })),
            Err(e) => warn_once(root, e),
        }
    }
    out
}

/// The profiles build, run and debug use: the enabled ones, the active one first (CLion's
/// switcher; else the first enabled), each with its toolchain applied. `None` keeps the
/// automatic discovery of configured build directories: no saved profile and no enabled preset.
pub fn profiles(root: &Path, settings: &CMakeSettings, toolchains: &[Toolchain]) -> Option<Vec<CMakeProfile>> {
    let mut enabled: Vec<_> = listed(root, settings).into_iter().filter(|p| p.enabled).collect();
    if settings.profiles.is_none() && enabled.is_empty() {
        return None;
    }
    let active = &settings.active_profile;
    // A selection saved when its configure preset had a single build preset names the configure preset.
    if let Some(at) = enabled
        .iter()
        .position(|p| p.name == *active)
        .or_else(|| enabled.iter().position(|p| p.preset.as_ref().is_some_and(|r| r.configure == *active)))
    {
        let active = enabled.remove(at);
        enabled.insert(0, active);
    }
    // `cmake --preset` fails when the `cmake` on PATH is older than the presets file
    // (`version` 10 needs 3.31; 3.28 reports "Unrecognized version field"). A build
    // directory records the CMake that wrote it. Presets that are not configured yet
    // share that CMake; otherwise the newest `cmake` on PATH that can read the file.
    let recorded = enabled.iter().find_map(|profile| cmake_from_cache(root, profile));
    let fallback = recorded.clone().or_else(|| cmake_new_enough(root));
    for profile in &mut enabled {
        // A preset file is shared, and names the toolchain of whoever wrote it: on a machine
        // without one of that name the preset uses the default toolchain.
        if profile.preset.is_some() && toolchain::missing(toolchains, &profile.toolchain) {
            profile.toolchain.clear();
        }
        // A saved profile's name that no longer exists resolves to no toolchain at all, rather
        // than to the default one: applying another toolchain's paths would be a build nobody
        // asked for. The launch says so (`cmake_toolchain` in `ide-host`).
        if let Some(toolchain) = toolchain::find(toolchains, &profile.toolchain)
            .filter(|_| !toolchain::missing(toolchains, &profile.toolchain))
        {
            toolchain::apply(profile, toolchain);
        }
        // A container's `cmake` is the image's: a path from this machine's cache or `PATH`
        // would name a different file there.
        if !profile.container
            && profile.preset.is_some()
            && profile.cmake_program.is_none()
            && let Some(cmake) = cmake_from_cache(root, profile).or_else(|| fallback.clone())
        {
            profile.cmake_program = Some(cmake);
        }
    }
    Some(enabled)
}

/// `CMAKE_COMMAND` from `profile`'s build directory, when that executable is still there.
fn cmake_from_cache(root: &Path, profile: &CMakeProfile) -> Option<PathBuf> {
    let dir = if profile.build_dir.trim().is_empty() {
        super::default_build_dir(&profile.build_type)
    } else {
        profile.build_dir.clone()
    };
    let path = PathBuf::from(&dir);
    let build = if path.is_absolute() { path } else { root.join(path) };
    let cache = fs::read_to_string(build.join("CMakeCache.txt")).ok()?;
    let command = cache.lines().find_map(|line| line.strip_prefix("CMAKE_COMMAND:INTERNAL="))?.trim();
    let cmake = PathBuf::from(command);
    cmake.is_file().then_some(cmake)
}

/// The schema version of the presets file CMake reads (`CMakeUserPresets.json` wins).
fn presets_schema_version(root: &Path) -> Option<u64> {
    for name in ["CMakeUserPresets.json", "CMakePresets.json"] {
        let Ok(text) = fs::read_to_string(root.join(name)) else { continue };
        let Ok(value) = parse(&text) else { continue };
        if let Some(version) = value.get("version").and_then(|v| v.as_u64()) {
            return Some(version);
        }
    }
    None
}

/// CMake release that introduced each presets schema version. See `cmake-presets(7)`.
fn cmake_required(schema: u64) -> (u32, u32, u32) {
    match schema {
        0 | 1 => (3, 19, 0),
        2 => (3, 20, 0),
        3 => (3, 21, 0),
        4 => (3, 23, 0),
        5 => (3, 24, 0),
        6 => (3, 25, 0),
        7 => (3, 27, 0),
        8 => (3, 28, 0),
        9 => (3, 30, 0),
        10 => (3, 31, 0),
        11 => (4, 3, 0),
        _ => (4, 4, 0),
    }
}

/// Newest `cmake` on `PATH` that can read a presets file of this schema. Older files keep
/// whichever `cmake` is first on `PATH`; probing would change projects that already build.
fn cmake_new_enough(root: &Path) -> Option<PathBuf> {
    let required = cmake_required(presets_schema_version(root)?);
    if required <= (3, 28, 0) {
        return None;
    }
    let path = std::env::var_os("PATH")?;
    let mut best: Option<(PathBuf, (u32, u32, u32))> = None;
    for dir in std::env::split_paths(&path) {
        for name in ["cmake.exe", "cmake"] {
            let candidate = dir.join(name);
            if !candidate.is_file() {
                continue;
            }
            let Some(version) = cmake_version(&candidate) else { continue };
            if version < required {
                continue;
            }
            if best.as_ref().is_none_or(|(_, have)| version > *have) {
                best = Some((candidate, version));
            }
        }
    }
    best.map(|(cmake, _)| cmake)
}

type CmakeVersion = (u32, u32, u32);

fn cmake_version(cmake: &Path) -> Option<CmakeVersion> {
    use std::sync::Mutex;
    static CACHE: Mutex<BTreeMap<PathBuf, Option<CmakeVersion>>> = Mutex::new(BTreeMap::new());
    let mut cache = CACHE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(version) = cache.get(cmake) {
        return *version;
    }
    let mut command = std::process::Command::new(cmake);
    let version = ide_core::process::prepare(&mut command)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .output()
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| parse_cmake_version(&String::from_utf8_lossy(&out.stdout)));
    cache.insert(cmake.to_path_buf(), version);
    version
}

fn parse_cmake_version(text: &str) -> Option<(u32, u32, u32)> {
    let line = text.lines().find(|line| line.starts_with("cmake version "))?;
    let mut numbers = line["cmake version ".len()..].split(|c: char| !c.is_ascii_digit()).filter(|s| !s.is_empty());
    Some((numbers.next()?.parse().ok()?, numbers.next()?.parse().ok()?, numbers.next().unwrap_or("0").parse().ok()?))
}

/// Detection runs often; a broken presets file is logged when its problem first shows up.
fn warn_once(root: &Path, problem: String) {
    static REPORTED: std::sync::Mutex<BTreeMap<PathBuf, String>> = std::sync::Mutex::new(BTreeMap::new());
    let mut reported = REPORTED.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if reported.get(root) != Some(&problem) {
        tracing::warn!(root = %root.display(), "ignoring CMake presets: {problem}");
        reported.insert(root.to_path_buf(), problem);
    }
}

/// One profile per visible configure preset whose condition holds, in file order (the user
/// file's own presets after the project's); with several usable build presets, one per build
/// preset, called `<configure> - <build>` as in CLion. Empty without a presets file.
pub fn load(root: &Path) -> Result<Vec<CMakeProfile>, String> {
    let mut raw = Raw::default();
    let user = root.join(USER);
    if user.is_file() {
        // The user file implicitly includes the project file.
        let implicit = root.join(PROJECT).is_file().then(|| root.join(PROJECT));
        collect(root, &user, &mut raw, &mut HashSet::new(), implicit)?;
    } else if root.join(PROJECT).is_file() {
        collect(root, &root.join(PROJECT), &mut raw, &mut HashSet::new(), None)?;
    } else {
        return Ok(Vec::new());
    }
    let configure = Resolver::new(&raw.configure)?;
    let build = Resolver::new(&raw.build)?;
    let test = Resolver::new(&raw.test)?;
    let mut profiles = Vec::new();
    for name in &configure.order {
        let preset = configure.resolve(name)?;
        if preset.hidden {
            continue;
        }
        let generator = preset.value["generator"].as_str().map(String::from);
        let context = Context::new(root, name, generator.as_deref(), &preset);
        if !condition(&preset.value["condition"], &context) {
            continue;
        }
        let mut cmake_args = Vec::new();
        let build_dir = match preset.value["binaryDir"].as_str() {
            Some(dir) => relative(root, &context.expand(dir)),
            None => {
                // Without `binaryDir` (allowed from version 3), the build directory is ours to give.
                let dir = format!("build/{name}");
                cmake_args.extend(["-B".to_owned(), dir.clone()]);
                dir
            }
        };
        let companions = |resolver: &Resolver| -> Result<Vec<(String, Value)>, String> {
            let mut found = Vec::new();
            for other in &resolver.order {
                let candidate = resolver.resolve(other)?;
                let context = Context::new(root, other, generator.as_deref(), &candidate);
                if !candidate.hidden
                    && candidate.value["configurePreset"] == name.as_str()
                    && condition(&candidate.value["condition"], &context)
                {
                    found.push((other.clone(), candidate.value));
                }
            }
            Ok(found)
        };
        let build_presets = companions(&build)?;
        let cache_build_type = match &preset.value["cacheVariables"]["CMAKE_BUILD_TYPE"] {
            Value::String(s) => Some(s.as_str()),
            Value::Object(o) => o.get("value").and_then(Value::as_str),
            _ => None,
        };
        // `null` unsets a variable an inherited preset set.
        let cache_variables: Vec<String> = preset.value["cacheVariables"]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(_, value)| !value.is_null())
            .map(|(key, _)| key.clone())
            .collect();
        let toolchain_file = preset.value["toolchainFile"].as_str().is_some_and(|f| !f.trim().is_empty());
        let test_presets = companions(&test)?;
        let profile = |build_preset: Option<&(String, Value)>| {
            let field = |key: &str| build_preset.map_or(&Value::Null, |(_, b)| &b[key]);
            // The one that tests what the build preset builds.
            let test_preset = test_presets
                .iter()
                .find(|(_, t)| t["configuration"] == *field("configuration"))
                .or_else(|| test_presets.first());
            CMakeProfile {
                name: match build_preset {
                    Some((build, _)) if build_presets.len() > 1 => format!("{name} - {build}"),
                    _ => name.clone(),
                },
                // Multi-config generators take the configuration from the build preset; single-config
                // ones from CMAKE_BUILD_TYPE. Targets and run configurations follow the same one.
                build_type: cache_build_type
                    .or_else(|| field("configuration").as_str())
                    .map(|t| context.expand(t))
                    .filter(|t| !t.is_empty())
                    .unwrap_or_else(|| "Debug".into()),
                // Shown in the settings and kept by a copy; `cmake --preset` sets it by itself.
                generator: generator.clone().unwrap_or_default(),
                cmake_args: cmake_args.clone(),
                build_dir: build_dir.clone(),
                // A build preset's own job count wins over the IDE's default one.
                build_args: field("jobs").as_u64().map(|jobs| vec!["-j".into(), jobs.to_string()]).unwrap_or_default(),
                env: context.environment(),
                // Enabled until the user saves a selection. `listed` applies that selection.
                enabled: true,
                // CLion's vendor field picks the toolchain of a preset.
                toolchain: preset.value["vendor"]["jetbrains.com/clion"]["toolchain"]
                    .as_str()
                    .unwrap_or_default()
                    .into(),
                cmake_program: None,
                debugger: None,
                container: false,
                preset: Some(CMakePresetRef {
                    configure: name.clone(),
                    build: build_preset.map(|(name, _)| name.clone()),
                    test: test_preset.map(|(name, _)| name.clone()),
                    cache_variables: cache_variables.clone(),
                    toolchain_file,
                }),
            }
        };
        if build_presets.is_empty() {
            profiles.push(profile(None));
        } else {
            profiles.extend(build_presets.iter().map(|build| profile(Some(build))));
        }
    }
    Ok(profiles)
}

/// A presets file's JSON. Like CMake, it skips one leading UTF-8 BOM.
fn parse(text: &str) -> serde_json::Result<Value> {
    serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(text))
}

/// Presets by kind, each with the directory of the file that declared it (`${fileDir}`).
#[derive(Default)]
struct Raw {
    configure: Vec<(Value, PathBuf)>,
    build: Vec<(Value, PathBuf)>,
    test: Vec<(Value, PathBuf)>,
}

fn collect(
    root: &Path,
    file: &Path,
    raw: &mut Raw,
    seen: &mut HashSet<PathBuf>,
    implicit: Option<PathBuf>,
) -> Result<(), String> {
    let key = ide_core::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
    if !seen.insert(key) {
        // CMake allows a file to be included from several places; its presets count once.
        return Ok(());
    }
    let text = fs::read_to_string(file).map_err(|e| format!("{}: {e}", file.display()))?;
    let value = parse(&text).map_err(|e| format!("{}: {e}", file.display()))?;
    let dir = file.parent().unwrap_or(Path::new("")).to_path_buf();
    // From version 7, include paths may use the macros that need no preset ($penv, ${sourceDir}…).
    let context = Context::for_file(root, &dir);
    let includes = value["include"].as_array().into_iter().flatten().filter_map(Value::as_str);
    for include in implicit.into_iter().chain(includes.map(|i| dir.join(context.expand(i)))) {
        collect(root, &include, raw, seen, None)?;
    }
    for (field, out) in
        [("configurePresets", &mut raw.configure), ("buildPresets", &mut raw.build), ("testPresets", &mut raw.test)]
    {
        out.extend(value[field].as_array().into_iter().flatten().cloned().map(|p| (p, dir.clone())));
    }
    Ok(())
}

struct Resolved {
    value: Value,
    hidden: bool,
    file_dir: PathBuf,
}

struct Resolver<'a> {
    by_name: HashMap<&'a str, &'a (Value, PathBuf)>,
    order: Vec<String>,
}

impl<'a> Resolver<'a> {
    fn new(presets: &'a [(Value, PathBuf)]) -> Result<Self, String> {
        let mut by_name = HashMap::new();
        let mut order = Vec::new();
        for preset in presets {
            let name = preset.0["name"].as_str().ok_or("a preset has no name")?;
            if by_name.insert(name, preset).is_some() {
                return Err(format!("duplicate preset '{name}'"));
            }
            order.push(name.to_owned());
        }
        Ok(Self { by_name, order })
    }

    fn resolve(&self, name: &str) -> Result<Resolved, String> {
        let (own, file_dir) = self.by_name.get(name).ok_or_else(|| format!("unknown preset '{name}'"))?;
        Ok(Resolved {
            value: self.merged(name, &mut Vec::new())?,
            // `hidden` is not inherited, so it is read from the preset itself.
            hidden: own["hidden"].as_bool().unwrap_or(false),
            file_dir: file_dir.clone(),
        })
    }

    /// The preset with every inherited field filled in. Earlier parents win over later ones,
    /// and the preset's own fields over all of them.
    fn merged(&self, name: &str, stack: &mut Vec<String>) -> Result<Value, String> {
        if stack.iter().any(|s| s == name) {
            stack.push(name.into());
            return Err(format!("presets inherit in a cycle: {}", stack.join(" -> ")));
        }
        let (preset, _) = self.by_name.get(name).ok_or_else(|| format!("unknown preset '{name}'"))?;
        let mut out: Map<String, Value> = preset.as_object().cloned().unwrap_or_default();
        let parents: Vec<String> = match &preset["inherits"] {
            Value::String(s) => vec![s.clone()],
            Value::Array(a) => a.iter().filter_map(Value::as_str).map(String::from).collect(),
            _ => Vec::new(),
        };
        stack.push(name.into());
        for parent in parents {
            let parent = self.merged(&parent, stack)?;
            for (key, value) in parent.as_object().into_iter().flatten() {
                if NOT_INHERITED.contains(&key.as_str()) {
                    continue;
                }
                match (out.get_mut(key), value) {
                    (Some(Value::Object(mine)), Value::Object(theirs)) if MERGED.contains(&key.as_str()) => {
                        for (k, v) in theirs {
                            mine.entry(k.clone()).or_insert_with(|| v.clone());
                        }
                    }
                    (Some(_), _) => {}
                    (None, _) => {
                        out.insert(key.clone(), value.clone());
                    }
                }
            }
        }
        stack.pop();
        Ok(Value::Object(out))
    }
}

/// What macros expand to for one preset.
struct Context<'a> {
    source_dir: String,
    preset_name: &'a str,
    generator: Option<&'a str>,
    file_dir: String,
    environment: Map<String, Value>,
}

impl<'a> Context<'a> {
    fn new(root: &Path, preset_name: &'a str, generator: Option<&'a str>, preset: &Resolved) -> Self {
        Self {
            source_dir: slash(root),
            preset_name,
            generator,
            file_dir: slash(&preset.file_dir),
            environment: preset.value["environment"].as_object().cloned().unwrap_or_default(),
        }
    }

    /// For the paths of `include`: no preset, so `${presetName}`, `${generator}` and `$env{}`
    /// (without a preset environment, the IDE's) have nothing preset-specific to expand to.
    fn for_file(root: &Path, file_dir: &Path) -> Self {
        Self {
            source_dir: slash(root),
            preset_name: "",
            generator: None,
            file_dir: slash(file_dir),
            environment: Map::new(),
        }
    }

    fn expand(&self, text: &str) -> String {
        self.expand_with(text, &mut Vec::new())
    }

    fn expand_with(&self, text: &str, stack: &mut Vec<String>) -> String {
        let mut out = String::new();
        let mut rest = text;
        while let Some(at) = rest.find('$') {
            out.push_str(&rest[..at]);
            let tail = &rest[at..];
            let Some((namespace, name, len)) = macro_at(tail) else {
                out.push('$');
                rest = &tail[1..];
                continue;
            };
            match namespace {
                "" => match name {
                    "sourceDir" => out.push_str(&self.source_dir),
                    "sourceParentDir" => {
                        out.push_str(&slash(Path::new(&self.source_dir).parent().unwrap_or(Path::new(""))))
                    }
                    "sourceDirName" => out.push_str(
                        &Path::new(&self.source_dir).file_name().map(|n| n.to_string_lossy()).unwrap_or_default(),
                    ),
                    "presetName" => out.push_str(self.preset_name),
                    "generator" => out.push_str(self.generator.unwrap_or_default()),
                    "hostSystemName" => out.push_str(host_system_name()),
                    "fileDir" => out.push_str(&self.file_dir),
                    "dollar" => out.push('$'),
                    "pathListSep" => out.push(if cfg!(windows) { ';' } else { ':' }),
                    _ => out.push_str(&tail[..len]),
                },
                "env" => out.push_str(&self.variable(name, stack).unwrap_or_default()),
                "penv" => out.push_str(&std::env::var(name).unwrap_or_default()),
                // Vendor macros mean nothing to the IDE.
                "vendor" => {}
                _ => out.push_str(&tail[..len]),
            }
            rest = &tail[len..];
        }
        out.push_str(rest);
        out
    }

    /// `$env{name}`: the preset's environment (itself expanded), else the IDE's.
    fn variable(&self, name: &str, stack: &mut Vec<String>) -> Option<String> {
        match self.environment.get(name) {
            Some(Value::Null) => None,
            Some(Value::String(value)) if !stack.iter().any(|s| s == name) => {
                stack.push(name.into());
                let value = self.expand_with(value, stack);
                stack.pop();
                Some(value)
            }
            // A self-reference falls back to the inherited value, as `PATH=$env{PATH};…` intends.
            _ => std::env::var(name).ok(),
        }
    }

    /// The preset's environment, expanded; `null` entries (unset) are left out.
    fn environment(&self) -> BTreeMap<String, String> {
        self.environment.keys().filter_map(|k| Some((k.clone(), self.variable(k, &mut Vec::new())?))).collect()
    }
}

/// `${name}`, `$env{name}`… at the start of `text`: (namespace, name, length).
fn macro_at(text: &str) -> Option<(&str, &str, usize)> {
    let open = text.find('{')?;
    let namespace = &text[1..open];
    if !namespace.chars().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    let close = open + text[open..].find('}')?;
    Some((namespace, &text[open + 1..close], close + 1))
}

fn host_system_name() -> &'static str {
    match std::env::consts::OS {
        "windows" => "Windows",
        "macos" => "Darwin",
        "linux" => "Linux",
        "freebsd" => "FreeBSD",
        _ => "",
    }
}

fn slash(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// `dir` relative to `root` when it is inside it (the form profiles store), else absolute.
fn relative(root: &Path, dir: &str) -> String {
    let path = Path::new(dir);
    let absolute = if path.is_absolute() { path.to_path_buf() } else { root.join(path) };
    let mut normal = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normal.pop();
            }
            other => normal.push(other),
        }
    }
    let normal = dunce::simplified(&normal);
    // `${sourceDir}` expands to the root as given, so compare with that first; the canonical
    // form only helps when the preset spells the path differently (a symlink such as macOS's
    // `/var` -> `/private/var`, or an 8.3 short name on Windows).
    if let Ok(inner) = normal.strip_prefix(dunce::simplified(root)) {
        return slash(inner);
    }
    // The build directory may not exist yet: resolve its deepest existing ancestor.
    let canonical = |p: &Path| ide_core::canonicalize(p).ok();
    canonical(root)
        .and_then(|canonical_root| {
            let (existing, resolved) = normal.ancestors().find_map(|a| Some((a, canonical(a)?)))?;
            let resolved = resolved.join(normal.strip_prefix(existing).ok()?);
            Some(slash(resolved.strip_prefix(&canonical_root).ok()?))
        })
        .unwrap_or_else(|| slash(normal))
}

fn condition(condition: &Value, context: &Context) -> bool {
    let string = |key: &str| condition[key].as_str().map(|s| context.expand(s)).unwrap_or_default();
    let list = |key: &str| -> Vec<String> {
        condition[key].as_array().into_iter().flatten().filter_map(Value::as_str).map(|s| context.expand(s)).collect()
    };
    let matches = || regex::Regex::new(&string("regex")).is_ok_and(|r| r.is_match(&string("string")));
    let mut nested = condition["conditions"].as_array().into_iter().flatten().map(|c| self::condition(c, context));
    match condition {
        Value::Null => true,
        Value::Bool(b) => *b,
        _ => match condition["type"].as_str().unwrap_or_default() {
            "const" => condition["value"].as_bool().unwrap_or(false),
            "equals" => string("lhs") == string("rhs"),
            "notEquals" => string("lhs") != string("rhs"),
            "inList" => list("list").contains(&string("string")),
            "notInList" => !list("list").contains(&string("string")),
            "matches" => matches(),
            "notMatches" => !matches(),
            "anyOf" => nested.any(|b| b),
            "allOf" => nested.all(|b| b),
            "not" => !self::condition(&condition["condition"], context),
            // An unknown condition is an error for CMake; the preset is not usable.
            _ => false,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write(root: &Path, name: &str, value: Value) {
        fs::write(root.join(name), value.to_string()).unwrap();
    }

    fn names(profiles: &[CMakeProfile]) -> Vec<&str> {
        profiles.iter().map(|p| p.name.as_str()).collect()
    }

    #[test]
    fn inheritance_macros_conditions_and_companion_presets() {
        let root = tempfile::tempdir().unwrap();
        let host = host_system_name();
        write(
            root.path(),
            PROJECT,
            json!({"version": 6, "include": ["more/presets.json"],
                "configurePresets": [
                    {"name": "base", "hidden": true, "generator": "Ninja", "binaryDir": "${sourceDir}/out/${presetName}",
                        "cacheVariables": {"CMAKE_BUILD_TYPE": "Debug", "A": "base"},
                        "environment": {"FROM_BASE": "1", "SHARED": "base"}},
                    {"name": "release", "inherits": "base", "cacheVariables": {"CMAKE_BUILD_TYPE": {"type": "STRING", "value": "Release"}},
                        "environment": {"SHARED": "mine-$env{FROM_BASE}", "GONE": null}},
                    {"name": "other-host", "inherits": "base",
                        "condition": {"type": "notEquals", "lhs": "${hostSystemName}", "rhs": host}},
                    {"name": "this-host", "inherits": "base",
                        "condition": {"type": "allOf", "conditions": [
                            {"type": "inList", "string": "${hostSystemName}", "list": [host]},
                            {"type": "matches", "string": "${generator}", "regex": "^Nin"},
                            {"type": "not", "condition": {"type": "const", "value": false}}]}}
                ],
                "buildPresets": [
                    {"name": "build-release", "configurePreset": "release", "jobs": 3},
                    {"name": "build-release-2", "configurePreset": "release"}
                ],
                "testPresets": [{"name": "test-release", "configurePreset": "release"}]}),
        );
        fs::create_dir_all(root.path().join("more")).unwrap();
        write(
            &root.path().join("more"),
            "presets.json",
            json!({"version": 6, "configurePresets": [{"name": "included", "binaryDir": "${fileDir}/../build/inc"}]}),
        );
        let profiles = load(root.path()).unwrap();
        assert_eq!(names(&profiles), ["included", "release - build-release", "release - build-release-2", "this-host"]);
        let release = &profiles[1];
        assert_eq!(release.build_dir, "out/release");
        assert_eq!(release.build_type, "Release");
        assert_eq!(release.env["FROM_BASE"], "1");
        assert_eq!(release.env["SHARED"], "mine-1");
        assert!(!release.env.contains_key("GONE"));
        assert_eq!(release.build_args, ["-j", "3"]);
        let reference = release.preset.as_ref().unwrap();
        assert_eq!(reference.build.as_deref(), Some("build-release"));
        assert_eq!(reference.test.as_deref(), Some("test-release"));
        let extra = &profiles[2];
        assert_eq!(extra.build_dir, "out/release");
        assert_eq!(extra.build_type, "Release");
        assert_eq!(extra.build_args, [] as [&str; 0]);
        let reference = extra.preset.as_ref().unwrap();
        assert_eq!(reference.build.as_deref(), Some("build-release-2"));
        assert_eq!(reference.test.as_deref(), Some("test-release"));
        assert_eq!(profiles[0].build_dir, "build/inc");
        assert_eq!(profiles[3].build_type, "Debug");
        assert!(profiles[3].preset.as_ref().unwrap().build.is_none());
    }

    #[test]
    fn every_build_preset_of_a_configure_preset_is_selectable() {
        let root = tempfile::tempdir().unwrap();
        write(
            root.path(),
            PROJECT,
            json!({"version": 6,
                "configurePresets": [{"name": "x64", "generator": "Ninja Multi-Config", "binaryDir": "${sourceDir}/out/x64"}],
                "buildPresets": [
                    {"name": "x64-debug", "configurePreset": "x64", "configuration": "Debug"},
                    {"name": "x64-release", "configurePreset": "x64", "configuration": "Release"}],
                "testPresets": [
                    {"name": "test-release", "configurePreset": "x64", "configuration": "Release"},
                    {"name": "test-debug", "configurePreset": "x64", "configuration": "Debug"}]}),
        );
        let profiles = load(root.path()).unwrap();
        assert_eq!(names(&profiles), ["x64 - x64-debug", "x64 - x64-release"]);
        assert_eq!(profiles[0].build_type, "Debug");
        assert_eq!(profiles[0].build_dir, "out/x64");
        assert_eq!(profiles[0].preset.as_ref().unwrap().build.as_deref(), Some("x64-debug"));
        assert_eq!(profiles[1].build_type, "Release");
        assert_eq!(profiles[1].build_dir, "out/x64");
        assert_eq!(profiles[1].preset.as_ref().unwrap().build.as_deref(), Some("x64-release"));
        let tests: Vec<_> = profiles.iter().map(|p| p.preset.as_ref().unwrap().test.as_deref()).collect();
        assert_eq!(tests, [Some("test-debug"), Some("test-release")]);

        // Enabling the configure preset enables both, and one of them can be the active profile.
        let mut settings = CMakeSettings { enabled_presets: vec!["x64".into()], ..Default::default() };
        let active = |settings: &CMakeSettings| super::profiles(root.path(), settings, &[]).unwrap()[0].name.clone();
        settings.active_profile = "x64 - x64-release".into();
        assert_eq!(active(&settings), "x64 - x64-release");
        settings.active_profile = "x64".into();
        assert_eq!(active(&settings), "x64 - x64-debug");
    }

    #[test]
    fn user_presets_include_the_project_file_and_missing_binary_dir_is_given() {
        let root = tempfile::tempdir().unwrap();
        write(root.path(), PROJECT, json!({"version": 3, "configurePresets": [{"name": "dev"}]}));
        write(root.path(), USER, json!({"version": 3, "configurePresets": [{"name": "mine", "inherits": "dev"}]}));
        let profiles = load(root.path()).unwrap();
        assert_eq!(names(&profiles), ["dev", "mine"]);
        assert_eq!(profiles[1].build_dir, "build/mine");
        assert_eq!(profiles[1].cmake_args, ["-B", "build/mine"]);
    }

    #[test]
    fn files_saved_with_a_utf8_bom_are_read() {
        let root = tempfile::tempdir().unwrap();
        let with_bom =
            |name: &str, value: Value| fs::write(root.path().join(name), format!("\u{feff}{value}")).unwrap();
        with_bom(
            PROJECT,
            json!({"version": 10, "include": ["more.json"], "configurePresets": [{"name": "dev", "binaryDir": "out"}]}),
        );
        with_bom("more.json", json!({"version": 10, "configurePresets": [{"name": "extra"}]}));
        assert_eq!(names(&load(root.path()).unwrap()), ["extra", "dev"]);
        assert_eq!(presets_schema_version(root.path()), Some(10));
        fs::write(root.path().join(PROJECT), "\u{feff}\u{feff}{}").unwrap();
        assert!(load(root.path()).is_err(), "CMake drops one BOM, not two");
    }

    #[test]
    fn errors_are_reported_and_ignored_by_profiles() {
        let root = tempfile::tempdir().unwrap();
        write(
            root.path(),
            PROJECT,
            json!({"version": 3, "configurePresets": [
                {"name": "a", "inherits": "b"}, {"name": "b", "inherits": "a"}]}),
        );
        assert!(load(root.path()).unwrap_err().contains("cycle"));
        let explicit = CMakeProfile::default();
        let settings = CMakeSettings { profiles: Some(vec![explicit.clone()]), ..Default::default() };
        assert_eq!(profiles(root.path(), &settings, &[]), Some(vec![explicit]));
        assert_eq!(profiles(root.path(), &CMakeSettings::default(), &[]), None);
        write(root.path(), PROJECT, json!({"version": 3, "configurePresets": [{"name": "a"}, {"name": "a"}]}));
        assert!(load(root.path()).unwrap_err().contains("duplicate"));
        fs::write(root.path().join(PROJECT), "{").unwrap();
        assert!(load(root.path()).is_err());
    }

    #[test]
    fn build_preset_configuration_include_macros_and_unresolved_roots() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("app");
        fs::create_dir_all(root.join("cmake")).unwrap();
        write(
            &root,
            PROJECT,
            json!({"version": 7, "include": ["${sourceDir}/cmake/more.json"],
                "configurePresets": [{"name": "vs", "generator": "Ninja Multi-Config", "binaryDir": "${sourceDir}/out/vs"}],
                "buildPresets": [{"name": "vs-release", "configurePreset": "vs", "configuration": "Release"}]}),
        );
        write(&root.join("cmake"), "more.json", json!({"version": 7, "configurePresets": [{"name": "extra"}]}));
        let profiles = load(&root).unwrap();
        assert_eq!(names(&profiles), ["extra", "vs"]);
        // The build preset's configuration, so targets and runs match what CMake Build builds.
        assert_eq!(profiles[1].build_type, "Release");
        assert_eq!(profiles[1].build_dir, "out/vs");
        // A root spelled differently from its canonical form (`..`, symlinks, 8.3 names) still
        // gives relative build directories, existing or not.
        let spelled = base.path().join("app").join("cmake").join("..");
        assert_eq!(relative(&spelled, &slash(&root.join("out/vs"))), "out/vs");
        fs::create_dir_all(root.join("out/vs")).unwrap();
        assert_eq!(relative(&spelled, &slash(&root.join("out/vs"))), "out/vs");
        assert_eq!(relative(&root, "../elsewhere"), slash(&base.path().join("elsewhere")));
    }

    #[test]
    fn presets_are_listed_disabled_until_enabled_and_the_active_profile_comes_first() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(profiles(root.path(), &CMakeSettings::default(), &[]), None);
        write(
            root.path(),
            PROJECT,
            json!({"version": 3, "configurePresets": [
                {"name": "one", "binaryDir": "b1", "vendor": {"jetbrains.com/clion": {"toolchain": "MinGW"}}},
                {"name": "two", "binaryDir": "b2"}]}),
        );
        let mut settings = CMakeSettings::default();
        // Listed, but like CLion's imported presets disabled: automatic discovery stays.
        let listed_names = listed(root.path(), &settings);
        assert_eq!(names(&listed_names), ["one", "two"]);
        assert!(listed_names.iter().all(|p| !p.enabled));
        assert_eq!(listed_names[0].toolchain, "MinGW");
        assert_eq!(profiles(root.path(), &settings, &[]), None);
        settings.enabled_presets = vec!["two".into(), "one".into()];
        let explicit = |name: &str, enabled| CMakeProfile { name: name.into(), enabled, ..Default::default() };
        settings.profiles = Some(vec![explicit("Mine", true), explicit("Off", false)]);
        assert_eq!(names(&listed(root.path(), &settings)), ["Mine", "Off", "one", "two"]);
        assert_eq!(names(&profiles(root.path(), &settings, &[]).unwrap()), ["Mine", "one", "two"]);
        settings.active_profile = "two".into();
        assert_eq!(names(&profiles(root.path(), &settings, &[]).unwrap()), ["two", "Mine", "one"]);
        // An unknown or disabled active profile leaves the order alone.
        settings.active_profile = "Off".into();
        assert_eq!(names(&profiles(root.path(), &settings, &[]).unwrap())[0], "Mine");
        let toolchains = [
            Toolchain { name: "System".into(), ..Default::default() },
            Toolchain {
                name: "MinGW".into(),
                kind: ide_core::settings::ToolchainKind::MinGw,
                path: "/mingw".into(),
                ..Default::default()
            },
        ];
        let used = profiles(root.path(), &settings, &toolchains).unwrap();
        let one = used.iter().find(|p| p.name == "one").unwrap();
        assert!(one.cmake_args.iter().any(|a| a.starts_with("-DCMAKE_C_COMPILER=")), "{:?}", one.cmake_args);
        assert!(used[0].cmake_args.is_empty(), "the default System toolchain adds nothing");
        // `one` names MinGW, which this machine does not have: a shared preset still builds, with
        // the default toolchain. A saved profile's name that is gone is kept, for the launch to report.
        settings.profiles.as_mut().unwrap()[0].toolchain = "gone".into();
        let renamed = profiles(
            root.path(),
            &settings,
            &[Toolchain {
                name: "Ubuntu".into(),
                kind: ide_core::settings::ToolchainKind::Docker,
                image: "ubuntu:24.04".into(),
                ..Default::default()
            }],
        )
        .unwrap();
        let one = renamed.iter().find(|p| p.name == "one").unwrap();
        assert!(one.toolchain.is_empty() && one.container);
        let mine = renamed.iter().find(|p| p.name == "Mine").unwrap();
        assert!(mine.toolchain == "gone" && !mine.container && mine.cmake_args.is_empty(), "{mine:?}");
        // The preset that names none still gets the default toolchain, here the Docker one.
        assert!(renamed.iter().find(|p| p.name == "two").unwrap().container);
        settings.ignore_presets = true;
        assert_eq!(names(&profiles(root.path(), &settings, &[]).unwrap()), ["Mine"]);
        // Every saved profile disabled: nothing is built, no fallback to discovery.
        settings.profiles = Some(vec![explicit("Off", false)]);
        assert_eq!(profiles(root.path(), &settings, &[]), Some(vec![]));
        settings.profiles = None;
        assert_eq!(profiles(root.path(), &settings, &[]), None);
    }

    #[test]
    fn an_existing_build_uses_the_cmake_that_configured_it() {
        let root = tempfile::tempdir().unwrap();
        let cmake = root.path().join("cmake-4").join(if cfg!(windows) { "cmake.exe" } else { "cmake" });
        fs::create_dir_all(cmake.parent().unwrap()).unwrap();
        fs::write(&cmake, b"#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = fs::metadata(&cmake).unwrap().permissions();
            permissions.set_mode(0o755);
            fs::set_permissions(&cmake, permissions).unwrap();
        }
        let build = root.path().join("out");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("CMakeCache.txt"), format!("CMAKE_COMMAND:INTERNAL={}\n", slash(&cmake))).unwrap();
        write(root.path(), PROJECT, json!({"version": 10, "configurePresets": [{"name": "dev", "binaryDir": "out"}]}));
        let dev = CMakeSettings { enabled_presets: vec!["dev".into()], ..Default::default() };
        let used = profiles(root.path(), &dev, &[]).unwrap();
        assert_eq!(used[0].cmake_program.as_deref(), Some(cmake.as_path()));
        // A preset that has not been configured yet still uses that CMake: the one on PATH
        // may be too old to read the same presets file.
        write(
            root.path(),
            PROJECT,
            json!({"version": 10, "configurePresets": [
                {"name": "one", "binaryDir": "out"},
                {"name": "two", "binaryDir": "fresh"}
            ]}),
        );
        let both = CMakeSettings { enabled_presets: vec!["one".into(), "two".into()], ..Default::default() };
        let used = profiles(root.path(), &both, &[]).unwrap();
        assert!(used.iter().all(|p| p.cmake_program.as_deref() == Some(cmake.as_path())));
        assert_eq!(
            parse_cmake_version("cmake version 4.1.2 (CMake; JetBrains IDE bundle; build 36)\n"),
            Some((4, 1, 2))
        );
        assert!(cmake_required(10) > (3, 28, 0));
    }

    #[test]
    fn a_toolchain_leaves_what_the_preset_sets_alone() {
        let root = tempfile::tempdir().unwrap();
        write(
            root.path(),
            PROJECT,
            json!({"version": 3, "configurePresets": [
                {"name": "base", "hidden": true, "binaryDir": "out/${presetName}",
                    "cacheVariables": {"CMAKE_C_COMPILER": "clang", "CMAKE_MAKE_PROGRAM": "/opt/make"}},
                {"name": "cache", "inherits": "base", "generator": "MinGW Makefiles",
                    "cacheVariables": {"CMAKE_MAKE_PROGRAM": null}},
                {"name": "file", "generator": "Unix Makefiles", "binaryDir": "out/file", "toolchainFile": "cross.cmake"},
                {"name": "file-var", "binaryDir": "out/file-var",
                    "cacheVariables": {"CMAKE_TOOLCHAIN_FILE": "cross.cmake"}},
                {"name": "vs", "generator": "Visual Studio 17 2022", "binaryDir": "out/vs"},
                {"name": "multi", "generator": "Ninja Multi-Config", "binaryDir": "out/multi"},
                {"name": "plain", "binaryDir": "out/plain"}]}),
        );
        let settings = CMakeSettings {
            enabled_presets: ["cache", "file", "file-var", "vs", "multi", "plain"].map(String::from).to_vec(),
            ..Default::default()
        };
        let mingw = Toolchain {
            name: "MinGW".into(),
            kind: ide_core::settings::ToolchainKind::MinGw,
            path: "/mingw".into(),
            ..Default::default()
        };
        let used = profiles(root.path(), &settings, &[mingw]).unwrap();
        let defines = |name: &str| -> Vec<String> {
            let profile = used.iter().find(|p| p.name == name).unwrap();
            profile
                .cmake_args
                .iter()
                .filter_map(|a| a.strip_prefix("-D")?.split('=').next().map(String::from))
                .collect()
        };
        // Its own compiler stays; the make program it unset again comes from the toolchain.
        assert_eq!(defines("cache"), ["CMAKE_CXX_COMPILER", "CMAKE_MAKE_PROGRAM"]);
        assert!(defines("file").is_empty());
        assert!(defines("file-var").is_empty());
        // Visual Studio builds with MSBuild, Ninja Multi-Config with Ninja: never mingw32-make.
        assert_eq!(defines("vs"), ["CMAKE_C_COMPILER", "CMAKE_CXX_COMPILER"]);
        assert_eq!(defines("multi"), ["CMAKE_C_COMPILER", "CMAKE_CXX_COMPILER"]);
        assert_eq!(defines("plain"), ["CMAKE_C_COMPILER", "CMAKE_CXX_COMPILER"]);
    }
}
