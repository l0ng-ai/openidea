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
    if let Some(at) = enabled.iter().position(|p| p.name == settings.active_profile) {
        let active = enabled.remove(at);
        enabled.insert(0, active);
    }
    for profile in &mut enabled {
        if let Some(toolchain) = toolchain::find(toolchains, &profile.toolchain) {
            toolchain::apply(profile, toolchain);
        }
    }
    Some(enabled)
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
/// file's own presets after the project's). Empty without a presets file.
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
        let companion = |resolver: &Resolver| -> Result<Option<(String, Value)>, String> {
            for other in &resolver.order {
                let candidate = resolver.resolve(other)?;
                let context = Context::new(root, other, generator.as_deref(), &candidate);
                if !candidate.hidden
                    && candidate.value["configurePreset"] == name.as_str()
                    && condition(&candidate.value["condition"], &context)
                {
                    return Ok(Some((other.clone(), candidate.value)));
                }
            }
            Ok(None)
        };
        let build_preset = companion(&build)?;
        // Multi-config generators take the configuration from the build preset; single-config
        // ones from CMAKE_BUILD_TYPE. Targets and run configurations follow the same one.
        let build_type = match &preset.value["cacheVariables"]["CMAKE_BUILD_TYPE"] {
            Value::String(s) => Some(s.clone()),
            Value::Object(o) => o.get("value").and_then(Value::as_str).map(String::from),
            _ => None,
        }
        .or_else(|| build_preset.as_ref().and_then(|(_, b)| b["configuration"].as_str().map(String::from)))
        .map(|t| context.expand(&t))
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| "Debug".into());
        let mut build_args = Vec::new();
        // A build preset's own job count wins over the IDE's default one.
        if let Some(jobs) = build_preset.as_ref().and_then(|(_, b)| b["jobs"].as_u64()) {
            build_args.extend(["-j".to_owned(), jobs.to_string()]);
        }
        // `null` unsets a variable an inherited preset set.
        let cache_variables: Vec<String> = preset.value["cacheVariables"]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(_, value)| !value.is_null())
            .map(|(key, _)| key.clone())
            .collect();
        let toolchain_file = preset.value["toolchainFile"].as_str().is_some_and(|f| !f.trim().is_empty());
        profiles.push(CMakeProfile {
            name: name.clone(),
            build_type,
            // Shown in the settings and kept by a copy; `cmake --preset` sets it by itself.
            generator: generator.clone().unwrap_or_default(),
            cmake_args,
            build_dir,
            build_args,
            env: context.environment(),
            // Listed but disabled until enabled in the settings, as CLion imports presets.
            enabled: false,
            // CLion's vendor field picks the toolchain of a preset.
            toolchain: preset.value["vendor"]["jetbrains.com/clion"]["toolchain"].as_str().unwrap_or_default().into(),
            cmake_program: None,
            debugger: None,
            preset: Some(CMakePresetRef {
                configure: name.clone(),
                build: build_preset.map(|(name, _)| name),
                test: companion(&test)?.map(|(name, _)| name),
                cache_variables,
                toolchain_file,
            }),
        });
    }
    Ok(profiles)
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
    let key = dunce::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
    if !seen.insert(key) {
        // CMake allows a file to be included from several places; its presets count once.
        return Ok(());
    }
    let text = fs::read_to_string(file).map_err(|e| format!("{}: {e}", file.display()))?;
    let value: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", file.display()))?;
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
    let canonical = |p: &Path| dunce::canonicalize(p).ok();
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
        assert_eq!(names(&profiles), ["included", "release", "this-host"]);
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
        assert_eq!(profiles[0].build_dir, "build/inc");
        assert_eq!(profiles[2].build_type, "Debug");
        assert!(profiles[2].preset.as_ref().unwrap().build.is_none());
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
        settings.ignore_presets = true;
        assert_eq!(names(&profiles(root.path(), &settings, &[]).unwrap()), ["Mine"]);
        // Every saved profile disabled: nothing is built, no fallback to discovery.
        settings.profiles = Some(vec![explicit("Off", false)]);
        assert_eq!(profiles(root.path(), &settings, &[]), Some(vec![]));
        settings.profiles = None;
        assert_eq!(profiles(root.path(), &settings, &[]), None);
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
                {"name": "cache", "inherits": "base", "generator": "Unix Makefiles",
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
        assert_eq!(defines("plain"), ["CMAKE_C_COMPILER", "CMAKE_CXX_COMPILER", "CMAKE_MAKE_PROGRAM"]);
    }
}
