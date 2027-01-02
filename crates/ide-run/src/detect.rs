//! Run configuration detection from build files at the project root, or from the
//! builds nested in a folder that holds several repositories.
//!
//! Detection never fails: unreadable or malformed files simply contribute nothing.

pub(crate) mod cmake;
mod dotnet;
mod swiftpm;
pub(crate) mod xcode;
mod xcode_test;
mod zig;

use crate::RunConfig;
use ide_core::project_roots::expand_members;
use ide_core::settings::UnrealSettings;
use ide_workspace::unreal::targets::{self, TargetKind};
use serde_json::Value as Json;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

/// Where detectors look for projects: the folders discovery finds and the ones the user linked.
pub(crate) struct Search<'a> {
    skip_dir: &'a dyn Fn(&Path) -> bool,
    linked: &'a [PathBuf],
    linked_only: bool,
    unreal: UnrealSettings,
}

impl<'a> Search<'a> {
    pub(crate) fn new(skip_dir: &'a dyn Fn(&Path) -> bool, linked: &'a [PathBuf]) -> Self {
        Self { skip_dir, linked, linked_only: false, unreal: UnrealSettings::default() }
    }

    pub(crate) fn with_unreal(self, unreal: &UnrealSettings) -> Self {
        Self { unreal: unreal.clone(), ..self }
    }

    fn projects(&self, root: &Path, stop_at_match: bool, marked: impl Fn(&Path) -> bool) -> Vec<PathBuf> {
        let mut dirs = Vec::new();
        if !self.linked_only {
            dirs = ide_core::project_roots::discover_matching_skipping(
                root,
                ide_core::project_roots::SEARCH_DEPTH,
                stop_at_match,
                &ide_core::CancellationToken::new(),
                self.skip_dir,
                &marked,
            );
        }
        dirs.extend(self.linked.iter().filter(|dir| marked(dir)).cloned());
        dirs.sort();
        dirs.dedup();
        dirs
    }
}

/// What linking `dir` would add to `root`: configurations of its build files, without those of a
/// build above it (a CMake subdirectory, a recursive Makefile).
pub(crate) fn detect_linkable(
    root: &Path,
    dir: &Path,
    settings: &ide_core::settings::CMakeSettings,
    toolchains: &[ide_core::settings::Toolchain],
) -> Vec<RunConfig> {
    let linked = [dir.to_path_buf()];
    let search = Search { skip_dir: &|_| false, linked: &linked, linked_only: true, unreal: UnrealSettings::default() };
    let mut out = detect_with_cmake_settings(root, None, None, Some((settings, toolchains)), &search);
    let below = |names: &[&str]| {
        dir.ancestors().skip(1).take_while(|a| a.starts_with(root)).any(|a| first_existing(a, names).is_some())
    };
    let (cmake, make) = (below(&["CMakeLists.txt"]), below(MAKEFILES));
    out.retain(|c| !(cmake && c.kind.starts_with("cmake") || make && c.kind == "make"));
    out
}

const MAKEFILES: &[&str] = &["Makefile", "makefile", "GNUmakefile"];

pub(crate) fn detect(root: &Path) -> Vec<RunConfig> {
    detect_excluding(root, &[])
}

pub(crate) fn detect_excluding(root: &Path, excluded_poms: &[PathBuf]) -> Vec<RunConfig> {
    detect_with_profiles(root, excluded_poms, None)
}

pub(crate) fn detect_with_profiles(
    root: &Path,
    excluded_poms: &[PathBuf],
    profiles: Option<&[ide_core::settings::CMakeProfile]>,
) -> Vec<RunConfig> {
    detect_with_cmake_settings(root, Some(excluded_poms), profiles, None, &Search::new(&|_| false, &[]))
}

/// The root CMake project uses the settings' profiles and its presets; nested CMake projects
/// (a folder of several repositories) use their own presets, filtered by the same settings.
pub(crate) fn detect_with_cmake(
    root: &Path,
    excluded_poms: &[PathBuf],
    settings: &ide_core::settings::CMakeSettings,
    toolchains: &[ide_core::settings::Toolchain],
) -> Vec<RunConfig> {
    detect_with_cmake_skipping(root, Some(excluded_poms), settings, toolchains, &Search::new(&|_| false, &[]))
}

pub(crate) fn detect_with_cmake_skipping(
    root: &Path,
    excluded_poms: Option<&[PathBuf]>,
    settings: &ide_core::settings::CMakeSettings,
    toolchains: &[ide_core::settings::Toolchain],
    search: &Search,
) -> Vec<RunConfig> {
    let profiles = cmake::presets::profiles(root, settings, toolchains);
    detect_with_cmake_settings(root, excluded_poms, profiles.as_deref(), Some((settings, toolchains)), search)
}

fn detect_with_cmake_settings(
    root: &Path,
    excluded_poms: Option<&[PathBuf]>,
    profiles: Option<&[ide_core::settings::CMakeProfile]>,
    cmake_settings: Option<(&ide_core::settings::CMakeSettings, &[ide_core::settings::Toolchain])>,
    search: &Search,
) -> Vec<RunConfig> {
    let mut out = Vec::new();
    detect_node(root, search, &mut out);
    detect_projects(root, &["deno.json", "deno.jsonc"], detect_deno, search, &mut out);
    detect_projects(root, &["Cargo.toml"], detect_cargo, search, &mut out);
    if !search.linked_only {
        detect_gradle(root, search, &mut out);
    }
    if let Some(excluded) = excluded_poms {
        detect_maven(root, excluded, search, &mut out);
    }
    if !search.linked_only {
        detect_go(root, search, &mut out);
    }
    detect_projects_matching(
        root,
        |dir| {
            ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "pytest.ini", "tox.ini", "manage.py"]
                .iter()
                .any(|name| dir.join(name).is_file())
                || [".venv", "venv"]
                    .iter()
                    .any(|name| dir.join(name).join(PyEnv::bin_dir()).join(PyEnv::python_exe()).is_file())
        },
        |dir, out| detect_python(root, dir, out),
        search,
        &mut out,
    );
    detect_projects(
        root,
        &["composer.json", "phpunit.xml", "phpunit.xml.dist", "phpunit.dist.xml"],
        detect_php,
        search,
        &mut out,
    );
    detect_projects_matching(root, ruby_project, detect_ruby, search, &mut out);
    detect_projects(root, &["rebar.config"], detect_rebar, search, &mut out);
    detect_projects(root, &["mix.exs"], detect_mix, search, &mut out);
    detect_projects(root, &["gleam.toml"], detect_gleam, search, &mut out);
    // A project's own `build.sbt` belongs to the build above it.
    detect_projects_matching(
        root,
        |dir| {
            dir.join("build.sbt").is_file()
                && !dir.ancestors().skip(1).take_while(|a| a.starts_with(root)).any(|a| a.join("build.sbt").is_file())
        },
        detect_sbt,
        search,
        &mut out,
    );
    detect_cmake_projects(root, profiles, cmake_settings, search, &mut out);
    detect_projects(root, &["build.zig"], zig::detect, search, &mut out);
    detect_projects(root, &["Package.swift"], swiftpm::detect, search, &mut out);
    if !search.linked_only {
        xcode_test::detect(root, &mut out);
    }
    // A UE project's `.sln` lists the engine's own tool projects; expanding it would bury the
    // run menu under dozens of `.NET Project` entries that cannot run from here.
    if !search.linked_only && !ide_workspace::unreal::is_project(root) {
        dotnet::detect(root, &mut out);
    }
    detect_projects(root, MAKEFILES, detect_make, search, &mut out);
    detect_projects(root, &["justfile", "Justfile", ".justfile"], detect_just, search, &mut out);
    detect_godot(root, search, &mut out);
    detect_projects(root, &["pubspec.yaml"], detect_flutter, search, &mut out);
    detect_projects_matching(root, xcode::is_project, xcode::detect, search, &mut out);
    detect_unreal(root, search, &mut out);
    if !search.linked_only {
        crate::external::detect(root, &mut out);
    }

    let mut seen = HashSet::new();
    out.retain(|c| seen.insert(c.id.clone()));
    out
}

/// Detects only CMake configurations (root profile/presets plus nested CMake projects),
/// avoiding unrelated language detectors and SDK queries when planning a CMake build.
pub(crate) fn detect_cmake_only(
    root: &Path,
    settings: &ide_core::settings::CMakeSettings,
    toolchains: &[ide_core::settings::Toolchain],
    search: &Search,
) -> Vec<RunConfig> {
    let profiles = cmake::presets::profiles(root, settings, toolchains);
    let mut out = Vec::new();
    detect_cmake_projects(root, profiles.as_deref(), Some((settings, toolchains)), search, &mut out);
    let mut seen = HashSet::new();
    out.retain(|c| seen.insert(c.id.clone()));
    out
}

fn detect_cmake_projects(
    root: &Path,
    profiles: Option<&[ide_core::settings::CMakeProfile]>,
    cmake_settings: Option<(&ide_core::settings::CMakeSettings, &[ide_core::settings::Toolchain])>,
    search: &Search,
    out: &mut Vec<RunConfig>,
) {
    for dir in search.projects(root, true, |dir| dir.join("CMakeLists.txt").is_file()) {
        let start = out.len();
        if dir == root {
            cmake::detect(&dir, profiles, out);
        } else {
            // The settings' own profiles describe the root project's build directories only.
            let nested = cmake_settings.and_then(|(settings, toolchains)| {
                let presets_only = ide_core::settings::CMakeSettings { profiles: None, ..settings.clone() };
                cmake::presets::profiles(&dir, &presets_only, toolchains)
            });
            cmake::detect(&dir, nested.as_deref(), out);
        }
        if dir != root {
            let scope = Scope::new(root, &dir);
            for config in &mut out[start..] {
                config.id = scope.id(&config.id);
                config.name = scope.name(&config.name);
                for task in &mut config.extras.before_launch {
                    if matches!(task.kind.as_str(), "run" | "build") && !task.target.is_empty() {
                        task.target = scope.id(&task.target);
                    }
                }
                crate::scope::rebase(config, &dir, Some(root));
            }
        }
    }
}

fn detect_projects(
    root: &Path,
    markers: &[&str],
    detect: impl Fn(&Path, &mut Vec<RunConfig>),
    search: &Search,
    out: &mut Vec<RunConfig>,
) {
    detect_projects_matching(
        root,
        |dir| {
            markers.iter().any(|marker| dir.join(marker).is_file())
                && (markers != ["Cargo.toml"] || !cargo_workspace_owns(root, dir))
        },
        detect,
        search,
        out,
    );
}

fn detect_projects_matching(
    root: &Path,
    marked: impl Fn(&Path) -> bool,
    detect: impl Fn(&Path, &mut Vec<RunConfig>),
    search: &Search,
    out: &mut Vec<RunConfig>,
) {
    let mut covered = HashSet::new();
    for dir in search.projects(root, false, marked) {
        if covered.contains(&dir) {
            continue;
        }
        let mut configs = Vec::new();
        detect(&dir, &mut configs);
        for config in &configs {
            if let Some(module) = &config.extras.module {
                covered.insert(ide_core::project_roots::resolve(&dir, Path::new(module)));
            }
        }
        if dir != root {
            let scope = Scope::new(root, &dir);
            for config in &mut configs {
                config.id = scope.id(&config.id);
                config.name = scope.name(&config.name);
                for task in &mut config.extras.before_launch {
                    if task.kind == "run" {
                        task.target = scope.id(&task.target);
                    }
                }
                crate::scope::rebase(config, &dir, Some(root));
            }
        }
        out.extend(configs);
    }
}

fn cargo_workspace_owns(root: &Path, dir: &Path) -> bool {
    let Some(manifest) = read_toml(&dir.join("Cargo.toml")) else { return false };
    if manifest.contains_key("workspace") {
        return false;
    }
    dir.ancestors()
        .skip(1)
        .take_while(|parent| parent.starts_with(root))
        .find_map(|parent| {
            let manifest = read_toml(&parent.join("Cargo.toml"))?;
            let workspace = manifest.get("workspace")?;
            let excluded = string_list(workspace.get("exclude"));
            Some(
                !excluded.iter().any(|excluded| dir.starts_with(parent.join(excluded)))
                    && !expand_members(parent, &excluded, "Cargo.toml")
                        .iter()
                        .any(|excluded| dir.starts_with(excluded)),
            )
        })
        .unwrap_or(false)
}

fn config(id: impl Into<String>, name: impl Into<String>, kind: &str, command: &str, args: &[&str]) -> RunConfig {
    RunConfig {
        id: id.into(),
        name: name.into(),
        kind: kind.to_owned(),
        command: command.to_owned(),
        args: args.iter().map(|a| (*a).to_owned()).collect(),
        cwd: None,
        env: BTreeMap::new(),
        detected: true,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    }
}

trait ConfigExt {
    fn test(self) -> Self;
    fn debug(self, adapter: &str) -> Self;
    fn in_dir(self, dir: Option<PathBuf>) -> Self;
}

impl ConfigExt for RunConfig {
    fn test(mut self) -> Self {
        self.is_test = true;
        self
    }
    fn debug(mut self, adapter: &str) -> Self {
        self.debug_adapter = Some(adapter.to_owned());
        self
    }
    fn in_dir(mut self, dir: Option<PathBuf>) -> Self {
        self.cwd = dir.map(Into::into);
        self
    }
}

fn read(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok()
}

fn read_json(path: &Path) -> Option<Json> {
    serde_json::from_str(&read(path)?).ok()
}

fn read_toml(path: &Path) -> Option<toml::Table> {
    read(path)?.parse::<toml::Table>().ok()
}

fn first_existing(root: &Path, names: &[&str]) -> Option<PathBuf> {
    names.iter().map(|n| root.join(n)).find(|p| p.is_file())
}

fn relative(root: &Path, dir: &Path) -> PathBuf {
    dir.strip_prefix(root).map(Path::to_path_buf).unwrap_or_else(|_| dir.to_path_buf())
}

// ---------------------------------------------------------------- node

pub(crate) fn is_test_script(name: &str) -> bool {
    matches!(name, "test" | "vitest" | "jest") || name.starts_with("test:")
}

/// The test runner a `package.json` script starts, when its output and test selection differ
/// from Jest / Vitest's: `playwright test`, `cypress run`, `mocha`, or `node --test` (`tsx --test`) with Node's own
/// reporters (the IDE adds its reporter next to them, which a reporter chosen here would clash with).
fn script_test_runner(script: &str) -> Option<&'static str> {
    let tokens: Vec<&str> = script.split(|c: char| c.is_whitespace() || matches!(c, '&' | '|' | ';')).collect();
    if tokens.windows(2).any(|w| w[0] == "playwright" && w[1] == "test") {
        return Some("playwright");
    }
    if tokens.windows(2).any(|w| w[0] == "cypress" && w[1] == "run") {
        return Some("cypress");
    }
    if tokens.iter().any(|t| matches!(t.rsplit('/').next(), Some("mocha" | "_mocha"))) {
        return Some("mocha");
    }
    // Jasmine too, through the IDE's hook like Mocha.
    if tokens.iter().any(|t| matches!(t.rsplit('/').next(), Some("jasmine" | "jasmine.js"))) {
        return Some("jasmine");
    }
    let node = tokens.iter().position(|t| matches!(*t, "node" | "tsx"))?;
    // Node's own options: up to the script (`node server.js --test` passes `--test` to the program).
    let mut options = Vec::new();
    for t in &tokens[node + 1..] {
        let value = options.last().is_some_and(|o| NODE_VALUE_OPTIONS.contains(o));
        if !value && !t.starts_with('-') {
            break;
        }
        options.push(*t);
    }
    (options.contains(&"--test") && !options.iter().any(|t| t.starts_with("--test-reporter"))).then_some("node-test")
}

/// Node options whose value is the next argument.
const NODE_VALUE_OPTIONS: &[&str] =
    &["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file"];

const PLAYWRIGHT_CONFIGS: &[&str] = &[
    "playwright.config.ts",
    "playwright.config.js",
    "playwright.config.mts",
    "playwright.config.mjs",
    "playwright.config.cts",
    "playwright.config.cjs",
];

const CYPRESS_CONFIGS: &[&str] = &[
    "cypress.config.ts",
    "cypress.config.js",
    "cypress.config.mts",
    "cypress.config.mjs",
    "cypress.config.cts",
    "cypress.config.cjs",
];

/// Pushes the package's scripts; returns the test runners they start.
fn push_scripts(
    pkg: &Json,
    pm: &str,
    prefix: Option<&str>,
    cwd: Option<PathBuf>,
    out: &mut Vec<RunConfig>,
) -> HashSet<&'static str> {
    let mut runners = HashSet::new();
    let Some(scripts) = pkg.get("scripts").and_then(Json::as_object) else { return runners };
    let mut names: Vec<&String> = scripts.keys().collect();
    names.sort();
    for script in names {
        let (id, name) = match prefix {
            Some(p) => (format!("npm:{p}:{script}"), format!("{p}: {pm} run {script}")),
            None => (format!("npm:{script}"), format!("{pm} run {script}")),
        };
        let mut c = config(id, name, "npm", pm, &["run", script]).in_dir(cwd.clone()).debug("js-debug");
        c.extras.module = cwd.as_deref().map(ide_core::ipc_path::to_ipc);
        let runner = scripts[script].as_str().and_then(script_test_runner);
        if is_test_script(script) || runner.is_some() {
            c = c.test();
        } else {
            // npm scripts prompt and read keys like a shell command: run them on a PTY (TERM set), so an
            // interactive script asks instead of erroring on a pipe stdin. Test scripts keep pipes for reporting.
            c.extras.emulate_terminal = true;
        }
        if let Some(runner) = runner {
            c.extras.test_runner = Some(runner.to_owned());
            runners.insert(runner);
        }
        out.push(c);
    }
    runners
}

/// `npx playwright test` for a package with a Playwright configuration that no script runs
/// (`npm init playwright` adds none).
fn push_playwright(
    dir: &Path,
    runners: &HashSet<&str>,
    prefix: Option<&str>,
    cwd: Option<PathBuf>,
    out: &mut Vec<RunConfig>,
) {
    if runners.contains("playwright") || first_existing(dir, PLAYWRIGHT_CONFIGS).is_none() {
        return;
    }
    let (id, name) = match prefix {
        Some(p) => (format!("playwright:{p}"), format!("{p}: playwright test")),
        None => ("playwright".to_owned(), "playwright test".to_owned()),
    };
    let mut c = config(id, name, "node", "npx", &["playwright", "test"]).in_dir(cwd.clone()).debug("js-debug").test();
    c.extras.module = cwd.as_deref().map(ide_core::ipc_path::to_ipc);
    c.extras.test_runner = Some("playwright".to_owned());
    out.push(c);
}

/// `npx cypress run` for a package that depends on Cypress or has its configuration, when no script runs it.
fn push_cypress(
    dir: &Path,
    pkg: &Json,
    runners: &HashSet<&str>,
    prefix: Option<&str>,
    cwd: Option<PathBuf>,
    out: &mut Vec<RunConfig>,
) {
    let depends =
        ["dependencies", "devDependencies"].iter().any(|k| pkg.get(k).and_then(|d| d.get("cypress")).is_some());
    if runners.contains("cypress") || !(depends || first_existing(dir, CYPRESS_CONFIGS).is_some()) {
        return;
    }
    let (id, name) = match prefix {
        Some(p) => (format!("cypress:{p}"), format!("{p}: cypress run")),
        None => ("cypress".to_owned(), "cypress run".to_owned()),
    };
    let mut c = config(id, name, "cypress", "npx", &["cypress", "run"]).in_dir(cwd.clone()).test();
    c.extras.module = cwd.as_deref().map(ide_core::ipc_path::to_ipc);
    out.push(c);
}

fn detect_node(root: &Path, search: &Search, out: &mut Vec<RunConfig>) {
    let mut covered = HashSet::new();
    let projects = search.projects(root, false, |dir| dir.join("package.json").is_file());
    for dir in projects {
        if !covered.insert(dir.clone()) {
            continue;
        }
        let Some(pkg) = read_json(&dir.join("package.json")) else { continue };
        let pm = ide_core::project_roots::package_manager(&dir);
        let rel = relative(root, &dir);
        let label = ide_core::ipc_path::to_ipc(&rel);
        let prefix = (dir != root).then_some(label.as_str());
        let cwd = (dir != root).then_some(rel);
        let runners = push_scripts(&pkg, pm, prefix, cwd.clone(), out);
        push_playwright(&dir, &runners, prefix, cwd.clone(), out);
        push_cypress(&dir, &pkg, &runners, prefix, cwd, out);
        for member_dir in ide_core::project_roots::node_workspace_members(&dir) {
            if !covered.insert(member_dir.clone()) {
                continue;
            }
            let Some(member) = read_json(&member_dir.join("package.json")) else { continue };
            let rel = relative(root, &member_dir);
            let name = member
                .get("name")
                .and_then(Json::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| ide_core::ipc_path::to_ipc(&rel));
            let name = if dir == root { name } else { format!("{label}:{name}") };
            let runners = push_scripts(&member, pm, Some(&name), Some(rel.clone()), out);
            push_playwright(&member_dir, &runners, Some(&name), Some(rel.clone()), out);
            push_cypress(&member_dir, &member, &runners, Some(&name), Some(rel), out);
        }
    }
}

// ---------------------------------------------------------------- deno

fn detect_deno(root: &Path, out: &mut Vec<RunConfig>) {
    let Some(path) = first_existing(root, &["deno.json", "deno.jsonc"]) else { return };
    let Some(json) = read(&path).and_then(|s| serde_json::from_str::<Json>(&ide_core::jsonc::strip(&s)).ok()) else {
        return;
    };
    let Some(tasks) = json.get("tasks").and_then(Json::as_object) else { return };
    let mut names: Vec<&String> = tasks.keys().collect();
    names.sort();
    for task in names {
        let mut c = config(format!("deno:{task}"), format!("deno task {task}"), "deno", "deno", &["task", task]);
        if is_test_script(task) {
            c = c.test();
        }
        out.push(c);
    }
}

// ---------------------------------------------------------------- cargo

fn string_list(v: Option<&toml::Value>) -> Vec<String> {
    v.and_then(toml::Value::as_array)
        .map(|a| a.iter().filter_map(toml::Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default()
}

fn cargo_bins(dir: &Path, manifest: &toml::Table) -> Vec<String> {
    let package = manifest.get("package").and_then(toml::Value::as_table);
    let pkg_name = package.and_then(|p| p.get("name")).and_then(toml::Value::as_str).unwrap_or_default();
    let autobins = package.and_then(|p| p.get("autobins")).and_then(toml::Value::as_bool).unwrap_or(true);
    let mut bins = Vec::new();
    let mut explicit_paths = HashSet::new();
    if let Some(list) = manifest.get("bin").and_then(toml::Value::as_array) {
        for bin in list.iter().filter_map(toml::Value::as_table) {
            if let Some(name) = bin.get("name").and_then(toml::Value::as_str) {
                bins.push(name.to_owned());
            }
            if let Some(path) = bin.get("path").and_then(toml::Value::as_str) {
                explicit_paths.insert(path.trim_start_matches("./").replace('\\', "/"));
            }
        }
    }
    if autobins {
        if dir.join("src/main.rs").is_file() && !explicit_paths.contains("src/main.rs") && !pkg_name.is_empty() {
            bins.push(pkg_name.to_owned());
        }
        if let Ok(entries) = fs::read_dir(dir.join("src/bin")) {
            let mut extra: Vec<String> = entries
                .filter_map(Result::ok)
                .filter_map(|e| {
                    let path = e.path();
                    let name = e.file_name().to_string_lossy().into_owned();
                    if path.is_file() {
                        name.strip_suffix(".rs").map(str::to_owned)
                    } else if path.join("main.rs").is_file() {
                        Some(name)
                    } else {
                        None
                    }
                })
                .collect();
            extra.sort();
            bins.extend(extra);
        }
    }
    let mut seen = HashSet::new();
    bins.retain(|b| seen.insert(b.clone()));
    bins
}

fn detect_cargo(root: &Path, out: &mut Vec<RunConfig>) {
    let Some(manifest) = read_toml(&root.join("Cargo.toml")) else { return };
    let workspace = manifest.get("workspace").and_then(toml::Value::as_table);
    let is_workspace = workspace.is_some();

    let mut packages: Vec<(String, PathBuf, toml::Table)> = Vec::new();
    if let Some(name) = manifest.get("package").and_then(|p| p.get("name")).and_then(toml::Value::as_str) {
        packages.push((name.to_owned(), root.to_path_buf(), manifest.clone()));
    }
    if let Some(ws) = workspace {
        let exclude: HashSet<PathBuf> =
            string_list(ws.get("exclude")).iter().map(|e| root.join(e.trim_end_matches('/'))).collect();
        for dir in expand_members(root, &string_list(ws.get("members")), "Cargo.toml") {
            if exclude.contains(&dir) || dir == root {
                continue;
            }
            let Some(m) = read_toml(&dir.join("Cargo.toml")) else { continue };
            if let Some(name) = m.get("package").and_then(|p| p.get("name")).and_then(toml::Value::as_str) {
                packages.push((name.to_owned(), dir, m));
            }
        }
    }

    let mut used = HashSet::new();
    for (pkg, dir, m) in &packages {
        let bins = cargo_bins(dir, m);
        for bin in &bins {
            let mut args = vec!["run"];
            if is_workspace {
                args.extend(["-p", pkg.as_str()]);
            }
            if is_workspace || bins.len() > 1 {
                args.extend(["--bin", bin.as_str()]);
            }
            let id = if used.insert(format!("cargo:run:{bin}")) {
                format!("cargo:run:{bin}")
            } else {
                format!("cargo:run:{pkg}:{bin}")
            };
            let mut run = config(id, format!("cargo run {bin}"), "cargo", "cargo", &args).debug("codelldb");
            if dir != root {
                run.extras.module = Some(ide_core::ipc_path::to_ipc(&relative(root, dir)));
            }
            out.push(run);
        }
    }
    if packages.is_empty() && !is_workspace {
        return;
    }
    if is_workspace {
        for (pkg, dir, _) in &packages {
            let mut test = config(
                format!("cargo:test:{pkg}"),
                format!("cargo test {pkg}"),
                "cargo",
                "cargo",
                &["test", "-p", pkg],
            )
            .test()
            .debug("codelldb");
            test.extras.module = Some(ide_core::ipc_path::to_ipc(&relative(root, dir)));
            out.push(test);
        }
    }
    let ws_flag: &[&str] = if is_workspace { &["--workspace"] } else { &[] };
    let test_args: Vec<&str> = ["test"].iter().chain(ws_flag).copied().collect();
    let build_args: Vec<&str> = ["build"].iter().chain(ws_flag).copied().collect();
    out.push(config("cargo:test", "cargo test", "cargo", "cargo", &test_args).test().debug("codelldb"));
    out.push(config("cargo:build", "cargo build", "cargo", "cargo", &build_args));
}

// ---------------------------------------------------------------- gradle / maven

pub(crate) fn wrapper(root: &Path, unix: &str, windows: &str, fallback: &str) -> String {
    if cfg!(windows) {
        if root.join(windows).is_file() {
            return windows.to_owned();
        }
    } else if root.join(unix).is_file() {
        return format!("./{unix}");
    }
    fallback.to_owned()
}

/// Root build file plus one level of subproject build files.
fn collect_texts(root: &Path, names: &[&str]) -> Option<String> {
    let mut text = names.iter().find_map(|n| read(&root.join(n)))?;
    for dir in ide_core::project_roots::children(root) {
        for name in names {
            if let Some(t) = read(&dir.join(name)) {
                text.push('\n');
                text.push_str(&t);
            }
        }
    }
    Some(text)
}

fn applies_application_plugin(text: &str) -> bool {
    text.lines().any(|line| {
        let compact: String =
            line.split("//").next().unwrap_or_default().chars().filter(|c| !c.is_whitespace()).collect();
        compact == "application"
            || compact.starts_with("application{")
            || ["id'application'", "id\"application\"", "id(\"application\")", "id('application')"]
                .iter()
                .any(|p| compact.contains(p))
            || ["plugin:'application'", "plugin:\"application\"", "plugin=\"application\""]
                .iter()
                .any(|p| compact.contains(p))
    })
}

/// Ids, names and working directory of the configurations of a build nested in
/// `rel` (`None`: the build at the project root).
struct Scope(Option<String>);

impl Scope {
    fn new(root: &Path, dir: &Path) -> Self {
        Self((dir != root).then(|| relative(root, dir).to_string_lossy().replace('\\', "/")))
    }
    fn id(&self, base: &str) -> String {
        match &self.0 {
            Some(l) => format!("{base}:{l}"),
            None => base.to_owned(),
        }
    }
    fn name(&self, base: &str) -> String {
        match &self.0 {
            Some(l) => format!("{l}: {base}"),
            None => base.to_owned(),
        }
    }
    fn cwd(&self) -> Option<PathBuf> {
        self.0.as_ref().map(PathBuf::from)
    }
}

const GRADLE_SETTINGS: &[&str] = &["settings.gradle.kts", "settings.gradle"];
const GRADLE_BUILDS: &[&str] = &["build.gradle.kts", "build.gradle"];

fn detect_gradle(root: &Path, search: &Search, out: &mut Vec<RunConfig>) {
    let markers: Vec<&str> = GRADLE_SETTINGS.iter().chain(GRADLE_BUILDS).copied().collect();
    for dir in ide_core::project_roots::discover_jvm(root, &markers, search.skip_dir) {
        detect_gradle_build(root, &dir, out);
    }
}

fn detect_gradle_build(root: &Path, dir: &Path, out: &mut Vec<RunConfig>) {
    let has_settings = first_existing(dir, GRADLE_SETTINGS).is_some();
    let text = match collect_texts(dir, GRADLE_BUILDS) {
        Some(t) => t,
        None if has_settings => collect_texts_from_subdirs(dir, GRADLE_BUILDS),
        None => return,
    };
    let scope = Scope::new(root, dir);
    let cmd = wrapper(dir, "gradlew", "gradlew.bat", "gradle");
    let gradle = |id: &str, task: &str| {
        config(scope.id(id), scope.name(&format!("gradle {task}")), "gradle", &cmd, &[task]).in_dir(scope.cwd())
    };
    spring_boot_apps(root, dir, out);
    out.push(gradle("gradle:build", "build"));
    out.push(gradle("gradle:test", "test").test());
    if applies_application_plugin(&text) {
        out.push(gradle("gradle:run", "run"));
    }
    if text.contains("org.springframework.boot") {
        out.push(gradle("gradle:bootRun", "bootRun"));
    }
}

fn collect_texts_from_subdirs(root: &Path, names: &[&str]) -> String {
    let mut text = String::new();
    for dir in ide_core::project_roots::children(root) {
        for name in names {
            if let Some(t) = read(&dir.join(name)) {
                text.push_str(&t);
                text.push('\n');
            }
        }
    }
    text
}

fn detect_maven(root: &Path, excluded_poms: &[PathBuf], search: &Search, out: &mut Vec<RunConfig>) {
    for dir in ide_core::project_roots::discover_jvm(root, &["pom.xml"], search.skip_dir) {
        let pom = dir.join("pom.xml");
        let relative = pom.strip_prefix(root).unwrap_or(&pom);
        if !excluded_poms.iter().any(|excluded| excluded == relative) {
            detect_maven_build(root, &dir, out);
        }
    }
}

/// Configurations of the Maven / Gradle builds a user linked explicitly,
/// however deep below `root` or outside it (ids and working directory then absolute).
pub(crate) fn detect_builds(root: &Path, maven: &[PathBuf], gradle: &[PathBuf]) -> Vec<RunConfig> {
    let mut out = Vec::new();
    for dir in maven {
        detect_maven_build(root, dir, &mut out);
    }
    for dir in gradle {
        if GRADLE_SETTINGS.iter().chain(GRADLE_BUILDS).any(|name| dir.join(name).is_file()) {
            detect_gradle_build(root, dir, &mut out);
        }
    }
    let mut seen = HashSet::new();
    out.retain(|c| seen.insert(c.id.clone()));
    out
}

fn detect_maven_build(root: &Path, dir: &Path, out: &mut Vec<RunConfig>) {
    let Some(text) = collect_texts(dir, &["pom.xml"]) else { return };
    let scope = Scope::new(root, dir);
    let cmd = wrapper(dir, "mvnw", "mvnw.cmd", "mvn");
    let maven = |id: &str, goal: &str| {
        config(scope.id(id), scope.name(&format!("mvn {goal}")), "maven", &cmd, &[goal]).in_dir(scope.cwd())
    };
    spring_boot_apps(root, dir, out);
    out.push(maven("maven:package", "package"));
    out.push(maven("maven:test", "test").test());
    if text.contains("spring-boot-maven-plugin") {
        out.push(maven("maven:spring-boot:run", "spring-boot:run"));
    }
}

// ---------------------------------------------------------------- spring boot

/// Source files read per build when looking for `@SpringBootApplication` classes.
const SPRING_SCAN_FILES: usize = 400;

/// "Spring Boot" configurations for the `@SpringBootApplication` main classes of the
/// modules of the build in `build` that apply the Spring Boot plugin:
/// `java -cp ${classpath} <class>` in the module, the classpath resolved at launch.
fn spring_boot_apps(root: &Path, build: &Path, out: &mut Vec<RunConfig>) {
    let mut modules = vec![build.to_path_buf()];
    let mut level = vec![build.to_path_buf()];
    for _ in 0..ide_core::project_roots::SEARCH_DEPTH {
        level =
            level.iter().flat_map(|d| ide_core::project_roots::children(d)).filter(|d| !d.ends_with("src")).collect();
        modules.extend(level.iter().cloned());
    }
    let mut annotations = BootAnnotations::new(&modules);
    for module in &modules {
        if !applies_spring_boot(build, module) {
            continue;
        }
        // A budget per module: a large common library must not starve later app modules.
        let mut budget = SPRING_SCAN_FILES;
        let module_rel = (module != root).then(|| relative(root, module).to_string_lossy().replace('\\', "/"));
        for class in spring_boot_classes(module, &mut budget, &mut annotations) {
            let simple = class.rsplit(['.', '$']).next().unwrap_or(&class).to_owned();
            let id = match &module_rel {
                Some(m) => format!("application:{m}:{class}"),
                None => format!("application:{class}"),
            };
            let mut app =
                config(id, simple, "spring-boot", "java", &["-cp", "${classpath}", &class]).debug("java-debug");
            app.extras.module = Some(module_rel.clone().unwrap_or_default());
            out.push(app);
        }
    }
}

/// The module has main sources and Spring Boot on its classpath, as far as its build files
/// tell: its own build, or a build above it in `build` that hands Spring Boot to its modules,
/// references it (a dependency, the starter parent, the BOM or the plugin). A Maven module that
/// depends on Spring Boot through a parent or another module is a Spring Boot application even
/// without the packaging plugin; only `<pluginManagement>` alone doesn't count.
fn applies_spring_boot(build: &Path, module: &Path) -> bool {
    if !["java", "kotlin"].iter().any(|l| module.join("src/main").join(l).is_dir()) {
        return false;
    }
    if let Some(pom) = read(&module.join("pom.xml")) {
        if pom.contains("<packaging>pom</packaging>") {
            return false;
        }
        if references_spring_boot(&without_plugin_management(&pom)) {
            return true;
        }
    } else if GRADLE_BUILDS
        .iter()
        .filter_map(|n| read(&module.join(n)))
        .any(|text| applies_boot_gradle_plugin(&text) || text.contains("org.springframework.boot:"))
    {
        return true;
    }
    module.ancestors().skip(1).take_while(|dir| dir.starts_with(build)).any(|dir| {
        if let Some(pom) = read(&dir.join("pom.xml")) {
            return references_spring_boot(&without_plugin_management(&pom));
        }
        GRADLE_BUILDS.iter().filter_map(|n| read(&dir.join(n))).any(|text| {
            (text.contains("subprojects") || text.contains("allprojects")) && applies_boot_gradle_plugin(&text)
        })
    })
}

/// A POM (without its `<pluginManagement>`) referencing Spring Boot: a dependency or the parent
/// (`org.springframework.boot`), a starter, the BOM import or the plugin.
fn references_spring_boot(pom: &str) -> bool {
    ["org.springframework.boot", "spring-boot-starter", "spring-boot-dependencies", "spring-boot-maven-plugin"]
        .iter()
        .any(|m| pom.contains(m))
}

/// A Gradle build applying the plugin (`id("org.springframework.boot")`, `apply plugin: '…'`),
/// not only depending on Spring Boot (`org.springframework.boot:…`).
fn applies_boot_gradle_plugin(text: &str) -> bool {
    text.lines().any(|l| {
        let l = l.split("//").next().unwrap_or_default();
        ["org.springframework.boot\"", "org.springframework.boot'"].iter().any(|p| l.contains(p))
            && !l.contains("apply false")
    })
}

/// A POM without its `<pluginManagement>` sections, which configure plugins without applying them.
fn without_plugin_management(pom: &str) -> String {
    let mut out = String::with_capacity(pom.len());
    let mut rest = pom;
    while let Some(at) = rest.find("<pluginManagement>") {
        out.push_str(&rest[..at]);
        let Some(end) = rest[at..].find("</pluginManagement>") else { return out };
        rest = &rest[at + end + "</pluginManagement>".len()..];
    }
    out.push_str(rest);
    out
}

/// Annotations that mark a Spring Boot application class: `@SpringBootApplication`,
/// `@SpringCloudApplication`, and the project's own annotations meta-annotated with either.
struct BootAnnotations {
    /// `src/main/{java,kotlin}` of every module, where a project annotation is looked up.
    roots: Vec<PathBuf>,
    known: HashMap<String, bool>,
}

const BOOT_ANNOTATIONS: [&str; 2] = ["SpringBootApplication", "SpringCloudApplication"];

impl BootAnnotations {
    fn new(modules: &[PathBuf]) -> Self {
        let roots = modules
            .iter()
            .flat_map(|m| ["java", "kotlin"].map(|l| m.join("src/main").join(l)))
            .filter(|d| d.is_dir())
            .collect();
        Self { roots, known: HashMap::new() }
    }

    /// Whether `@name`, as written in a file of `package` with `imports`, marks an application.
    fn marks_application(&mut self, name: &str, package: Option<&str>, imports: &[&str]) -> bool {
        let simple = name.rsplit('.').next().unwrap_or(name);
        if BOOT_ANNOTATIONS.contains(&simple) {
            return true;
        }
        let qualified = if name.contains('.') {
            name.to_owned()
        } else if let Some(import) = imports.iter().find(|i| i.rsplit('.').next() == Some(name)) {
            (*import).to_owned()
        } else {
            match package {
                Some(p) => format!("{p}.{name}"),
                None => name.to_owned(),
            }
        };
        if qualified.starts_with("org.springframework.") {
            return false;
        }
        if let Some(&known) = self.known.get(&qualified) {
            return known;
        }
        // Not yet known: no cycle through an annotation that names itself.
        self.known.insert(qualified.clone(), false);
        let found = self.declares_boot_annotation(&qualified);
        self.known.insert(qualified, found);
        found
    }

    /// The project declares annotation `qualified` and annotates it as an application.
    fn declares_boot_annotation(&mut self, qualified: &str) -> bool {
        let path = qualified.replace('.', "/");
        let simple = qualified.rsplit('.').next().unwrap_or(qualified);
        let source = self
            .roots
            .iter()
            .flat_map(|r| ["java", "kt"].map(|x| r.join(format!("{path}.{x}"))))
            .find_map(|f| read(&f));
        let Some(src) = source else { return false };
        let code = strip_line_comments(&src);
        let Some(decl) = [format!("@interface {simple}"), format!("annotation class {simple}")]
            .iter()
            .find_map(|d| code.find(d.as_str()))
        else {
            return false;
        };
        let (package, imports) = package_and_imports(&code);
        annotations_in(&code[..decl]).iter().any(|a| self.marks_application(a, package.as_deref(), &imports))
    }
}

fn strip_line_comments(src: &str) -> String {
    src.lines().map(|l| l.split("//").next().unwrap_or_default()).collect::<Vec<_>>().join("\n")
}

fn package_and_imports(code: &str) -> (Option<String>, Vec<&str>) {
    let package = code
        .lines()
        .map(str::trim)
        .find_map(|l| l.strip_prefix("package "))
        .map(|p| p.trim_end_matches(';').trim().to_owned())
        .filter(|p| !p.is_empty());
    let imports = code
        .lines()
        .filter_map(|l| l.trim().strip_prefix("import "))
        .map(|i| i.trim_end_matches(';').trim())
        .filter(|i| !i.starts_with("static ") && !i.ends_with('*'))
        .collect();
    (package, imports)
}

/// Names of the annotations in `code` (`@Foo`, `@a.b.Foo(…)`), in order; `@interface` excluded.
fn annotations_in(code: &str) -> Vec<&str> {
    code.match_indices('@')
        .filter_map(|(at, _)| {
            let rest = &code[at + 1..];
            let len = rest.find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '.')).unwrap_or(rest.len());
            let name = rest[..len].trim_end_matches('.');
            (!name.is_empty() && name != "interface" && !name.starts_with("file:")).then_some(name)
        })
        .collect()
}

/// Binary names of the Spring Boot application classes with a `main` under
/// `src/main/{java,kotlin}`, from the shallowest packages that declare one (the
/// application class sits in the root package of the code it scans).
fn spring_boot_classes(module: &Path, budget: &mut usize, annotations: &mut BootAnnotations) -> Vec<String> {
    let mut found = Vec::new();
    let mut level: Vec<PathBuf> =
        ["java", "kotlin"].iter().map(|l| module.join("src/main").join(l)).filter(|d| d.is_dir()).collect();
    while !level.is_empty() && found.is_empty() && *budget > 0 {
        let mut next = Vec::new();
        for dir in &level {
            let Ok(entries) = fs::read_dir(dir) else { continue };
            let mut files = Vec::new();
            for e in entries.filter_map(Result::ok) {
                let path = e.path();
                match e.file_type() {
                    Ok(t) if t.is_dir() => next.push(path),
                    Ok(t) if t.is_file() && path.extension().is_some_and(|x| x == "java" || x == "kt") => {
                        files.push(path)
                    }
                    _ => {}
                }
            }
            files.sort();
            for file in files {
                if *budget == 0 {
                    break;
                }
                *budget -= 1;
                if fs::metadata(&file).is_ok_and(|m| m.len() > 256 * 1024) {
                    continue;
                }
                if let Some(class) = read(&file).and_then(|src| spring_boot_class(&src, &file, annotations)) {
                    found.push(class);
                }
            }
        }
        next.sort();
        level = next;
    }
    found
}

/// The class to launch for a source file declaring a Spring Boot application class with a `main`.
fn spring_boot_class(src: &str, file: &Path, annotations: &mut BootAnnotations) -> Option<String> {
    let code = strip_line_comments(src);
    let (package, imports) = package_and_imports(&code);
    let qualify = |name: &str| match &package {
        Some(p) => format!("{p}.{name}"),
        None => name.to_owned(),
    };
    let kotlin = file.extension().is_some_and(|x| x == "kt");
    if !(if kotlin { code.contains("fun main(") } else { code.contains("void main(") }) {
        return None;
    }
    // The annotation right before a class declaration: `@SpringBootApplication` or one carrying it.
    let at = annotations_in(&code)
        .into_iter()
        .find(|a| !a.starts_with("file:") && annotations.marks_application(a, package.as_deref(), &imports))?;
    let at = code.find(&format!("@{at}"))?;
    if kotlin && code.lines().any(|l| l.starts_with("fun main(")) {
        // A top-level `fun main` compiles into the file facade (`AppKt`, or `@file:JvmName`).
        let jvm_name =
            code.lines().find_map(|l| l.trim().strip_prefix("@file:JvmName(")?.split('"').nth(1).map(str::to_owned));
        let facade = jvm_name.unwrap_or_else(|| {
            // Kotlin's package part name replaces non-letters/non-digits and prefixes a leading digit.
            static INVALID: std::sync::LazyLock<regex::Regex> =
                std::sync::LazyLock::new(|| regex::Regex::new(r"[^\p{L}0-9]").unwrap());
            let stem = file.file_stem().unwrap_or_default().to_string_lossy();
            let stem = INVALID.replace_all(&stem, "_");
            let mut chars = stem.chars();
            match chars.next() {
                Some(c) if c.is_ascii_digit() => format!("_{stem}Kt"),
                Some(c) => format!("{}{}Kt", c.to_uppercase(), chars.as_str()),
                None => "Kt".into(),
            }
        });
        return Some(qualify(&facade));
    }
    let name: String = code[at..]
        .split_whitespace()
        .skip_while(|t| *t != "class")
        .nth(1)?
        .chars()
        .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '$')
        .collect();
    (!name.is_empty()).then(|| qualify(&name))
}

// ---------------------------------------------------------------- go

fn is_go_main_package(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else { return false };
    entries.filter_map(Result::ok).any(|e| {
        let name = e.file_name().to_string_lossy().into_owned();
        name.ends_with(".go")
            && !name.ends_with("_test.go")
            && read(&e.path()).is_some_and(|src| {
                src.lines()
                    .map(str::trim)
                    .find(|l| l.starts_with("package "))
                    .is_some_and(|l| l.trim_start_matches("package ").split_whitespace().next() == Some("main"))
            })
    })
}

fn detect_go(root: &Path, search: &Search, out: &mut Vec<RunConfig>) {
    if let Some(work) = read(&root.join("go.work")) {
        let mut seen = HashSet::new();
        for member in ide_core::go::work_modules(&work) {
            let dir = root.join(member);
            let dir = ide_core::canonicalize(&dir).unwrap_or(dir);
            if dir.join("go.mod").is_file() && seen.insert(dir.clone()) {
                let canonical_root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
                let rel = dir.strip_prefix(&canonical_root).unwrap_or(&dir).to_path_buf();
                detect_go_module(&dir, (!rel.as_os_str().is_empty()).then_some(rel), search, out);
            }
        }
        return;
    }
    for dir in ide_core::go::discover_modules(root, search.skip_dir, &ide_core::CancellationToken::new()) {
        let rel = relative(root, &dir);
        detect_go_module(&dir, (!rel.as_os_str().is_empty()).then_some(rel), search, out);
    }
}

/// Configs for the module in `dir`; `rel` is its path from the project root when nested.
fn detect_go_module(dir: &Path, rel: Option<PathBuf>, search: &Search, out: &mut Vec<RunConfig>) {
    let label = rel.as_ref().map(|r| r.to_string_lossy().replace('\\', "/"));
    let id = |base: &str| match &label {
        Some(l) => format!("{base}:{l}"),
        None => base.to_owned(),
    };
    let name = |base: &str| match &label {
        Some(l) => format!("{l}: {base}"),
        None => base.to_owned(),
    };
    if is_go_main_package(dir) {
        out.push(config(id("go:run"), name("go run ."), "go", "go", &["run", "."]).in_dir(rel.clone()).debug("delve"));
    }
    // A nested module owns its own commands, even when it lives at cmd/<name>.
    let commands = dir.join("cmd");
    if commands.symlink_metadata().is_ok_and(|m| m.is_dir())
        && !(search.skip_dir)(&commands)
        && !commands.join("go.mod").is_file()
    {
        for sub in ide_core::project_roots::children(&commands) {
            if (search.skip_dir)(&sub) || sub.join("go.mod").is_file() || !is_go_main_package(&sub) {
                continue;
            }
            let cmd = sub.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let target = format!("./cmd/{cmd}");
            out.push(
                config(id(&format!("go:run:{cmd}")), name(&format!("go run {target}")), "go", "go", &["run", &target])
                    .in_dir(rel.clone())
                    .debug("delve"),
            );
        }
    }
    out.push(
        config(id("go:test"), name("go test ./..."), "go", "go", &["test", "./..."]).in_dir(rel).test().debug("delve"),
    );
}

// ---------------------------------------------------------------- python

/// How to invoke tools inside the project's Python environment.
enum PyEnv {
    /// `uv run …`, `poetry run …`, `pdm run …`
    Runner(&'static str),
    /// A project-local virtualenv directory (relative to root).
    Venv(String),
    /// A pixi environment directory `.pixi/envs/<env>` (relative to root); tools
    /// also run as `pixi run …`, the interpreter directly for the debugger.
    Pixi(String),
    System,
}

impl PyEnv {
    fn detect(root: &Path) -> Self {
        if root.join("uv.lock").is_file() {
            return Self::Runner("uv");
        }
        if root.join("poetry.lock").is_file() {
            return Self::Runner("poetry");
        }
        if root.join("pdm.lock").is_file() {
            return Self::Runner("pdm");
        }
        for venv in [".venv", "venv"] {
            if root.join(venv).join(Self::bin_dir()).join(Self::python_exe()).is_file() {
                return Self::Venv(venv.to_owned());
            }
        }
        if let Some(env) = Self::pixi_env(root) {
            return Self::Pixi(env);
        }
        Self::System
    }

    /// [`PyEnv::detect`] of `dir`, else of the first of its parents up to `top` that has an
    /// environment: a Django project in `src/` uses the virtualenv or lock file next to it.
    /// Paths stay relative to `dir`.
    fn detect_within(top: &Path, dir: &Path) -> Self {
        for (up, base) in dir.ancestors().enumerate() {
            if !base.starts_with(top) {
                break;
            }
            let parent = "../".repeat(up);
            match Self::detect(base) {
                Self::System => {}
                Self::Venv(v) => return Self::Venv(format!("{parent}{v}")),
                Self::Pixi(v) => return Self::Pixi(format!("{parent}{v}")),
                runner => return runner,
            }
        }
        Self::System
    }

    /// The first pixi environment `.pixi/envs/<env>` holding a Python, relative
    /// to the root, in name order.
    fn pixi_env(root: &Path) -> Option<String> {
        let envs = root.join(".pixi/envs");
        let mut dirs: Vec<_> =
            std::fs::read_dir(&envs).into_iter().flatten().flatten().map(|e| e.path()).filter(|d| d.is_dir()).collect();
        dirs.sort_by_key(|d| d.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
        dirs.iter()
            .find(|d| d.join(Self::python_exe()).is_file() || d.join("bin").join(Self::python_exe()).is_file())
            .and_then(|d| d.strip_prefix(root).ok())
            .map(|rel| rel.to_string_lossy().replace('\\', "/"))
    }

    fn bin_dir() -> &'static str {
        if cfg!(windows) { "Scripts" } else { "bin" }
    }

    fn python_exe() -> &'static str {
        if cfg!(windows) { "python.exe" } else { "python" }
    }

    /// `(command, leading args)` to run `tool`, e.g. `("uv", ["run", "pytest"])`.
    fn tool(&self, root: &Path, tool: &str) -> (String, Vec<String>) {
        match self {
            Self::Runner(r) => ((*r).to_owned(), vec!["run".into(), tool.into()]),
            Self::Venv(v) => {
                let exe = if cfg!(windows) { format!("{tool}.exe") } else { tool.to_owned() };
                let rel = format!("{v}/{}/{exe}", Self::bin_dir());
                if root.join(&rel).is_file() {
                    (rel, Vec::new())
                } else {
                    let py = format!("{v}/{}/{}", Self::bin_dir(), Self::python_exe());
                    (py, vec!["-m".into(), tool.into()])
                }
            }
            Self::System => (tool.to_owned(), Vec::new()),
            // A pixi env's executables sit in `bin` (Unix) or `Scripts` (Windows)
            // like a venv's; else `pixi run` finds the tool.
            Self::Pixi(v) => {
                let exe = if cfg!(windows) { format!("{tool}.exe") } else { tool.to_owned() };
                for bin in ["Scripts", "bin"] {
                    let rel = format!("{v}/{bin}/{exe}");
                    if root.join(&rel).is_file() {
                        return (rel, Vec::new());
                    }
                }
                ("pixi".to_owned(), vec!["run".into(), tool.into()])
            }
        }
    }

    /// Whether a project virtualenv has `tool` installed.
    fn has_tool(&self, root: &Path, tool: &str) -> bool {
        let Self::Venv(v) = self else { return false };
        let exe = if cfg!(windows) { format!("{tool}.exe") } else { tool.to_owned() };
        root.join(v).join(Self::bin_dir()).join(exe).is_file()
    }

    fn python(&self) -> (String, Vec<String>) {
        match self {
            Self::Runner(r) => ((*r).to_owned(), vec!["run".into(), "python".into()]),
            Self::Venv(v) => (format!("{v}/{}/{}", Self::bin_dir(), Self::python_exe()), Vec::new()),
            Self::Pixi(v) => (Self::pixi_python(v), Vec::new()),
            Self::System => ((if cfg!(windows) { "python" } else { "python3" }).to_owned(), Vec::new()),
        }
    }

    /// `<env>/python.exe` (Windows) or `<env>/bin/python` of a pixi environment.
    fn pixi_python(env: &str) -> String {
        if cfg!(windows) {
            format!("{env}/{}", Self::python_exe())
        } else {
            format!("{env}/bin/{}", Self::python_exe())
        }
    }
}

/// The interpreter an imported debugger configuration runs with, as `(command, leading args)`:
/// a project virtualenv's `python` (what the debugger launches directly), else the detected
/// environment's (`uv run python`, `python3`). The command is relative to the root.
pub(crate) fn project_python(root: &Path) -> (String, Vec<String>) {
    for venv in [".venv", "venv"] {
        let rel = format!("{venv}/{}/{}", PyEnv::bin_dir(), PyEnv::python_exe());
        if root.join(&rel).is_file() {
            return (rel, Vec::new());
        }
    }
    if let Some(env) = PyEnv::pixi_env(root) {
        return (PyEnv::pixi_python(&env), Vec::new());
    }
    PyEnv::detect(root).python()
}

fn py_config(id: String, name: String, kind: &str, python: (String, Vec<String>), extra: &[&str]) -> RunConfig {
    py_run_config(id, name, kind, python, extra).debug("debugpy")
}

/// Like [`py_config`] for commands `debugpy` cannot launch (`python -c`), so they run only.
fn py_run_config(
    id: String,
    name: String,
    kind: &str,
    (command, mut args): (String, Vec<String>),
    extra: &[&str],
) -> RunConfig {
    args.extend(extra.iter().map(|a| (*a).to_owned()));
    let mut c = config(id, name, kind, &command, &[]);
    c.args = args;
    c
}

/// The variable a module-level `name = Flask(...)` / `name = FastAPI(...)` assigns, if any.
fn web_app(text: &str, class: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let (var, value) = line.split_once('=')?;
        let var = var.trim_end().split(':').next()?.trim_end();
        (is_ident(var) && is_web_app_call(value, class)).then(|| var.to_owned())
    })
}

/// Whether `value` starts with a `Flask(...)` / `FastAPI(...)` or `flask.Flask(...)` / `fastapi.FastAPI(...)` call.
fn is_web_app_call(value: &str, class: &str) -> bool {
    let value = value.trim_start();
    let value = value.strip_prefix(&format!("{}.", class.to_lowercase())).unwrap_or(value);
    value.strip_prefix(class).is_some_and(|call| call.trim_start().starts_with('('))
}

fn is_ident(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|c| c.is_alphanumeric() || c == '_')
}

/// The names Flask CLI and uvicorn call when they are given a module: `module:create_app()` / `--factory`.
const WEB_APP_FACTORIES: [&str; 2] = ["create_app", "make_app"];

/// The module-level `create_app` / `make_app` factory returning a `Flask(...)` / `FastAPI(...)`
/// instance, if any. A factory that also returns something else, or is a method or nested
/// function, is ignored; only straight-line code in the function's own body is examined.
fn web_app_factory(text: &str, class: &str) -> Option<&'static str> {
    let lines = python_code_lines(text);
    for factory in WEB_APP_FACTORIES {
        let prefix = format!("def {factory}(");
        let Some(start) = lines.iter().position(|(indent, code)| *indent == 0 && code.starts_with(prefix.as_str()))
        else {
            continue;
        };
        let mut end = lines.len();
        for (j, (indent, code)) in lines.iter().enumerate().skip(start + 1) {
            if *indent == 0 && !code.is_empty() {
                end = j;
                break;
            }
        }
        let body = &lines[start + 1..end];
        let Some(base) = body.iter().find(|entry| !entry.1.is_empty()).map(|entry| entry.0) else {
            continue;
        };
        if base > 0 && is_factory_body(body, base, class) {
            return Some(factory);
        }
    }
    None
}

/// Whether a factory body with its statements at indentation `base` returns a `class` instance:
/// directly (`return Flask(...)`) or through a variable assigned to one (`app = Flask(...)`;
/// `return app`). Every return must match one of those forms.
fn is_factory_body(lines: &[(usize, String)], base: usize, class: &str) -> bool {
    let mut assigned: Option<String> = None;
    let mut returns = 0usize;
    let mut other_return = false;
    let mut skip_indent: Option<usize> = None;
    for (indent, code) in lines {
        if code.is_empty() {
            continue;
        }
        if let Some(skip) = skip_indent {
            if *indent > skip {
                continue;
            }
            skip_indent = None;
        }
        // A nested function or class may have returns of its own; ignore its whole body.
        if code.starts_with("def ") || code.starts_with("async def ") || code.starts_with("class ") {
            skip_indent = Some(*indent);
            continue;
        }
        if let Some(expr) = return_expr(code) {
            returns += 1;
            let factory = if expr.is_empty() {
                false
            } else if is_ident(expr) && assigned.as_deref() == Some(expr) {
                true
            } else {
                is_web_app_call(expr, class)
            };
            if !factory {
                other_return = true;
            }
            continue;
        }
        if *indent == base
            && let Some((var, value)) = assignment_parts(code)
        {
            if is_web_app_call(value, class) {
                assigned = Some(var.to_owned());
            } else if assigned.as_deref() == Some(var) {
                assigned = None;
            }
        }
    }
    returns > 0 && !other_return
}

/// Lines of Python code with comments removed and string literals blanked, paired with their
/// leading whitespace width. This keeps calls in comments and docstrings out of the scan.
fn python_code_lines(text: &str) -> Vec<(usize, String)> {
    let mut lines = Vec::new();
    let mut triple: Option<char> = None;
    for raw in text.lines() {
        let indent = raw.chars().take_while(|c| *c == ' ' || *c == '\t').count();
        let chars: Vec<char> = raw.chars().collect();
        let mut code = String::new();
        let mut quote: Option<char> = None;
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            if let Some(q) = triple {
                if c == '\\' {
                    i += 2;
                } else if c == q && i + 2 < chars.len() && chars[i + 1] == q && chars[i + 2] == q {
                    triple = None;
                    code.push_str("\"\"");
                    i += 3;
                } else {
                    i += 1;
                }
                continue;
            }
            if let Some(q) = quote {
                if c == '\\' {
                    i += 2;
                } else if c == q {
                    quote = None;
                    i += 1;
                } else {
                    i += 1;
                }
                continue;
            }
            match c {
                '#' => break,
                '"' | '\'' => {
                    if i + 2 < chars.len() && chars[i + 1] == c && chars[i + 2] == c {
                        triple = Some(c);
                        code.push_str("\"\"");
                        i += 3;
                    } else {
                        quote = Some(c);
                        code.push_str("\"\"");
                        i += 1;
                    }
                }
                _ => {
                    code.push(c);
                    i += 1;
                }
            }
        }
        lines.push((indent, code.trim().to_owned()));
    }
    lines
}

/// The expression of a `return` statement (empty for a bare `return`), if `line` is one.
fn return_expr(line: &str) -> Option<&str> {
    let rest = line.strip_prefix("return")?;
    if let Some(c) = rest.chars().next()
        && (c.is_alphanumeric() || c == '_')
    {
        return None;
    }
    Some(rest.trim())
}

/// `name = value` or `name: Type = value` on one line, where `name` is an identifier.
fn assignment_parts(line: &str) -> Option<(&str, &str)> {
    for (i, _) in line.match_indices('=') {
        let prev = line[..i].chars().next_back();
        let next = line[i + 1..].chars().next();
        if next == Some('=')
            || matches!(prev, Some('=' | '!' | '<' | '>' | '+' | '-' | '*' | '/' | '%' | '&' | '|' | '^' | '@' | ':'))
        {
            continue;
        }
        let var = line[..i].trim_end().split(':').next()?.trim_end();
        return is_ident(var).then_some((var, line[i + 1..].trim_start()));
    }
    None
}

/// The `run` configuration for a FastAPI app or factory: `python -m uvicorn module:name [--factory] --reload`.
fn fastapi_config(dir: &str, module: &str, target: &str, factory: bool, python: (String, Vec<String>)) -> RunConfig {
    let app = format!("{module}:{target}");
    let mut args = vec!["-m", "uvicorn", app.as_str()];
    if factory {
        args.push("--factory");
    }
    args.push("--reload");
    if !dir.is_empty() {
        args.extend(["--app-dir", "src"]);
    }
    py_config(format!("fastapi:{dir}{app}"), format!("uvicorn {app}"), "fastapi", python, &args)
}

/// The `flask run` configuration for the given `FLASK_APP` value.
fn flask_config(app: String, python: (String, Vec<String>)) -> RunConfig {
    // `FLASK_APP` / `FLASK_DEBUG`, which every Flask reads (`--app` / `--debug` need 2.2).
    let mut c =
        py_config(format!("flask:{app}"), format!("flask run ({app})"), "flask", python, &["-m", "flask", "run"]);
    c.env.insert("FLASK_APP".into(), app);
    c.env.insert("FLASK_DEBUG".into(), "1".into());
    c
}

fn uses_pytest(root: &Path) -> bool {
    if ["pytest.ini", "tox.ini", "conftest.py"].iter().any(|f| root.join(f).is_file()) {
        return true;
    }
    if read(&root.join("setup.cfg")).is_some_and(|s| s.contains("[tool:pytest]")) {
        return true;
    }
    // A `tests` folder alone means pytest unless its tests are the standard library's unittest.
    if read(&root.join("pyproject.toml"))
        .is_some_and(|py| py.contains("pytest") || (root.join("tests").is_dir() && !uses_unittest(root)))
    {
        return true;
    }
    ["requirements.txt", "requirements-dev.txt", "requirements_dev.txt", "dev-requirements.txt"]
        .iter()
        .any(|f| read(&root.join(f)).is_some_and(|s| s.contains("pytest")))
}

/// Whether the project's test modules (`test*.py` at the root and in `tests/` / `test/`) use the
/// standard library's unittest and none of them pytest.
fn uses_unittest(root: &Path) -> bool {
    const MAX_TEST_MODULES: usize = 50;
    let mut found = false;
    for dir in [root.to_path_buf(), root.join("tests"), root.join("test")] {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        // Filter to `test*.py` before taking the bounded window, so cache, metadata and data
        // files cannot push the test modules out of it.
        let modules = entries.flatten().filter(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            name.starts_with("test") && name.ends_with(".py")
        });
        for entry in modules.take(MAX_TEST_MODULES) {
            let Some(text) = read(&entry.path()) else { continue };
            if text
                .lines()
                .any(|l| l.trim_start().starts_with("import pytest") || l.trim_start().starts_with("from pytest"))
            {
                return false;
            }
            found |= text.lines().any(|l| {
                let l = l.trim_start();
                l.starts_with("import unittest") || l.starts_with("from unittest")
            });
        }
    }
    found
}

/// A `module:qualname` entry point of a `pyproject.toml` script, both dotted identifiers.
fn entry_point_target(target: &str) -> Option<(&str, &str)> {
    let (module, qualname) = target.split_once(':')?;
    (dotted_identifier(module) && dotted_identifier(qualname)).then_some((module, qualname))
}

fn dotted_identifier(text: &str) -> bool {
    !text.is_empty()
        && text.split('.').all(|part| {
            let mut chars = part.chars();
            matches!(chars.next(), Some(c) if c.is_alphabetic() || c == '_')
                && chars.all(|c| c.is_alphanumeric() || c == '_')
        })
}

/// The target of a Poetry script: a string, or a table with a `reference` and a console type.
/// GUI scripts (`type = "gui"`) open no terminal and are not run configurations.
fn poetry_script_reference(value: &toml::Value) -> Option<&str> {
    match value {
        toml::Value::String(reference) => Some(reference),
        toml::Value::Table(table) => {
            let kind = match table.get("type") {
                None => "console",
                Some(kind) => kind.as_str()?,
            };
            if kind != "console" {
                return None;
            }
            table.get("reference").and_then(toml::Value::as_str)
        }
        _ => None,
    }
}

fn valid_script_name(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

fn add_console_script(
    scripts: &mut BTreeMap<String, String>,
    targets: &mut HashSet<String>,
    name: &str,
    reference: &str,
) {
    if !valid_script_name(name) || scripts.contains_key(name) || entry_point_target(reference).is_none() {
        return;
    }
    if !targets.insert(reference.to_owned()) {
        return;
    }
    scripts.insert(name.to_owned(), reference.to_owned());
}

/// The project's console scripts from `pyproject.toml`: PEP 621 `[project.scripts]` and
/// `[project.gui-scripts]`, and Poetry `[tool.poetry.scripts]`. Sorted by script name; a name or
/// target listed twice (in both layouts, for example) is offered once.
fn console_scripts(manifest: &toml::Table) -> Vec<(String, String)> {
    let mut scripts = BTreeMap::new();
    let mut targets = HashSet::new();
    let project = manifest.get("project").and_then(toml::Value::as_table);
    for section in ["scripts", "gui-scripts"] {
        let table = project.and_then(|p| p.get(section)).and_then(toml::Value::as_table);
        for (name, value) in table.into_iter().flatten() {
            if let Some(reference) = value.as_str() {
                add_console_script(&mut scripts, &mut targets, name, reference);
            }
        }
    }
    let poetry = manifest
        .get("tool")
        .and_then(toml::Value::as_table)
        .and_then(|tool| tool.get("poetry"))
        .and_then(toml::Value::as_table)
        .and_then(|poetry| poetry.get("scripts"))
        .and_then(toml::Value::as_table);
    for (name, value) in poetry.into_iter().flatten() {
        if let Some(reference) = poetry_script_reference(value) {
            add_console_script(&mut scripts, &mut targets, name, reference);
        }
    }
    scripts.into_iter().collect()
}

/// The `python -c` code importing `module` and calling `qualname` (through `getattr` for a
/// dotted name), exiting with its return value as the wrapper `pip` installs for a console
/// script does.
fn console_script_code(name: &str, module: &str, qualname: &str) -> String {
    // Its name, not `-c`, is what the script's usage text shows.
    let mut code = format!("import importlib, sys; sys.argv[0] = '{name}'; fn = importlib.import_module('{module}');");
    for attr in qualname.split('.') {
        code.push_str(&format!(" fn = getattr(fn, '{attr}');"));
    }
    code.push_str(" sys.exit(fn())");
    code
}

/// Python configurations of the project at `root`, a folder of the opened project `top`.
fn detect_python(top: &Path, root: &Path, out: &mut Vec<RunConfig>) {
    let markers = ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "pytest.ini", "tox.ini", "manage.py"];
    let env = PyEnv::detect_within(top, root);
    // A project virtualenv or pixi environment marks a Python project too
    // (scripts + tests without packaging files).
    let venv = matches!(env, PyEnv::Venv(_) | PyEnv::Pixi(_));
    if !venv && !markers.iter().any(|m| root.join(m).is_file()) {
        return;
    }
    if root.join("manage.py").is_file() {
        out.push(py_config(
            "django:runserver".into(),
            "manage.py runserver".into(),
            "django",
            env.python(),
            &["manage.py", "runserver"],
        ));
    }
    // `src/main.py` runs as `main` with `src` on the path (uvicorn `--app-dir`, a file path for `FLASK_APP`).
    let apps = [("app.py", "app"), ("wsgi.py", "wsgi"), ("main.py", "main"), ("app/main.py", "app.main")];
    let candidates: Vec<(&str, &str, &str, String)> = ["", "src/"]
        .into_iter()
        .flat_map(|dir| apps.map(|(file, module)| (dir, file, module)))
        .filter_map(|(dir, file, module)| {
            read(&root.join(format!("{dir}{file}"))).map(|text| (dir, file, module, text))
        })
        .collect();
    // A module-level assignment wins over a factory, even one in another candidate file.
    let mut explicit = false;
    for (dir, file, module, text) in &candidates {
        let (dir, file, module, text) = (*dir, *file, *module, text.as_str());
        if let Some(var) = web_app(text, "FastAPI") {
            explicit = true;
            out.push(fastapi_config(dir, module, var.as_str(), false, env.python()));
        } else if let Some(var) = web_app(text, "Flask") {
            explicit = true;
            let target = if dir.is_empty() { module.to_owned() } else { format!("{dir}{file}") };
            let app = if var == "app" { target } else { format!("{target}:{var}") };
            out.push(flask_config(app, env.python()));
        }
    }
    if !explicit {
        for (dir, file, module, text) in &candidates {
            let (dir, file, module, text) = (*dir, *file, *module, text.as_str());
            if let Some(factory) = web_app_factory(text, "FastAPI") {
                out.push(fastapi_config(dir, module, factory, true, env.python()));
            } else if let Some(factory) = web_app_factory(text, "Flask") {
                let target = if dir.is_empty() { module.to_owned() } else { format!("{dir}{file}") };
                out.push(flask_config(format!("{target}:{factory}()"), env.python()));
            }
        }
    }
    let mut modules = Vec::new();
    for base in [root.to_path_buf(), root.join("src")] {
        for dir in ide_core::project_roots::children(&base) {
            let name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let ident = !name.is_empty() && name.chars().all(|c| c.is_alphanumeric() || c == '_');
            if ident && !matches!(name.as_str(), "venv" | "tests" | "test") && dir.join("__main__.py").is_file() {
                modules.push(name);
            }
        }
    }
    modules.sort();
    modules.dedup();
    for m in modules {
        out.push(py_config(
            format!("python:module:{m}"),
            format!("python -m {m}"),
            "python",
            env.python(),
            &["-m", &m],
        ));
    }
    if let Some(manifest) = read_toml(&root.join("pyproject.toml")) {
        for (name, target) in console_scripts(&manifest) {
            let Some((module, qualname)) = entry_point_target(&target) else { continue };
            let code = console_script_code(&name, module, qualname);
            // `debugpy` has no launch conversion for `python -c` (`src/features/debugger/launch.ts`),
            // so project console scripts run only.
            out.push(py_run_config(
                format!("python:script:{name}"),
                format!("python {name}"),
                "python",
                env.python(),
                &["-c", &code],
            ));
        }
    }
    // Only an environment of the folder itself makes it a pytest project: one borrowed from a
    // parent would give every folder with a `requirements.txt` its own pytest run. Runner
    // environments (uv, poetry, pdm) are recognized when pytest is declared, via `uses_pytest`,
    // since `has_tool` only inspects a local virtualenv.
    let own_pytest = matches!(env, PyEnv::Venv(ref v) if !v.starts_with("../")) && env.has_tool(root, "pytest");
    if uses_pytest(root) || own_pytest {
        out.push(py_config("pytest".into(), "pytest".into(), "pytest", env.tool(root, "pytest"), &[]).test());
    } else if !root.join("manage.py").is_file() && uses_unittest(root) {
        out.push(
            py_config("unittest".into(), "python -m unittest".into(), "unittest", env.python(), &["-m", "unittest"])
                .test(),
        );
    }
    // After pytest: a project set up for pytest (pytest-django) keeps it as the default test runner.
    if root.join("manage.py").is_file() {
        out.push(
            py_config(
                "django:test".into(),
                "manage.py test".into(),
                "django-test",
                env.python(),
                &["manage.py", "test"],
            )
            .test(),
        );
    }
}

// ---------------------------------------------------------------- php

/// Composer script names that are lifecycle events Composer fires itself, not commands to run.
fn is_composer_event(name: &str) -> bool {
    name.starts_with("pre-") || name.starts_with("post-") || name == "command"
}

/// The PHPUnit entry point: the project's `vendor/bin/pest` or `vendor/bin/phpunit`, else a global `phpunit`.
fn phpunit_command(root: &Path) -> (String, &'static str) {
    for (runner, label) in [("pest", "Pest"), ("phpunit", "PHPUnit")] {
        let bin = format!("vendor/bin/{runner}{}", if cfg!(windows) { ".bat" } else { "" });
        if root.join(&bin).is_file() {
            return (bin, label);
        }
    }
    ("phpunit".to_owned(), "PHPUnit")
}

/// Composer projects (`composer.json`) and PHPUnit suites (`phpunit.xml`, `phpunit.xml.dist`).
fn detect_php(root: &Path, out: &mut Vec<RunConfig>) {
    let composer = read_json(&root.join("composer.json"));
    let phpunit_xml = first_existing(root, &["phpunit.xml", "phpunit.xml.dist", "phpunit.dist.xml"]);
    if composer.is_none() && phpunit_xml.is_none() {
        return;
    }
    let requires = |name: &str| {
        composer.as_ref().is_some_and(|c| {
            ["require", "require-dev"]
                .iter()
                .any(|k| c.get(k).and_then(Json::as_object).is_some_and(|m| m.contains_key(name)))
        })
    };
    if root.join("artisan").is_file() {
        out.push(config("php:artisan-serve", "artisan serve", "php", "php", &["artisan", "serve"]).debug("php-debug"));
    }
    // A Symfony application: PHP's own web server on the front controller's folder. The
    // Symfony CLI's `symfony serve` is not required, and cannot be given Xdebug's options.
    if requires("symfony/framework-bundle")
        && root.join("bin/console").is_file()
        && root.join("public/index.php").is_file()
    {
        out.push(
            config("php:symfony-serve", "Symfony server", "php", "php", &["-S", "127.0.0.1:8000", "-t", "public"])
                .debug("php-debug"),
        );
    }
    let scripts = composer.as_ref().and_then(|c| c.get("scripts")).and_then(Json::as_object);
    for name in scripts.into_iter().flat_map(|m| m.keys()) {
        if is_composer_event(name) {
            continue;
        }
        let c = config(
            format!("composer:{name}"),
            format!("composer {name}"),
            "composer",
            "composer",
            &["run-script", name],
        );
        out.push(if name == "test" { c.test() } else { c });
    }
    if phpunit_xml.is_some()
        || requires("phpunit/phpunit")
        || requires("pestphp/pest")
        || root.join("vendor/bin/phpunit").is_file()
        || root.join("vendor/bin/pest").is_file()
    {
        let (command, label) = phpunit_command(root);
        let mut c = config("phpunit", label, "phpunit", &command, &[]).test().debug("php-debug");
        // A configuration file with a non-default name must be passed explicitly.
        let named = phpunit_xml.as_deref().and_then(Path::file_name).map(|n| n.to_string_lossy().into_owned());
        if let Some(file) = named.filter(|f| f == "phpunit.dist.xml") {
            c.args = vec!["--configuration".into(), file];
        }
        // First test configuration is the default for context runs; PHPUnit beats a generic `composer test`.
        let at = out.iter().position(|o| o.is_test).unwrap_or(out.len());
        out.insert(at, c);
    }
}

// ---------------------------------------------------------------------- ruby

/// Tasks a Rakefile defines statically: `task :name`, `task "name" => deps`,
/// `task name: [...]`, qualified by enclosing `namespace` blocks. `desc` lines are
/// skipped; a `Rake::TestTask` contributes `test`. `load`/`import`ed files are not followed.
pub(crate) fn rake_tasks(src: &str) -> Vec<String> {
    let mut tasks = Vec::new();
    let mut namespaces: Vec<String> = Vec::new();
    let mut depth: Vec<bool> = Vec::new(); // per open block: whether it is a namespace
    let name_of = |rest: &str| -> Option<String> {
        let rest = rest.trim_start();
        let (name, _) = if let Some(r) = rest.strip_prefix(':') {
            r.split(|c: char| !(c.is_alphanumeric() || c == '_')).next().map(|n| (n.to_owned(), ()))?
        } else if let Some(r) = rest.strip_prefix(['"', '\'']) {
            r.split(['"', '\'']).next().map(|n| (n.to_owned(), ()))?
        } else {
            let n: String = rest.chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
            (!n.is_empty() && rest[n.len()..].starts_with(':')).then_some((n, ()))?
        };
        (!name.is_empty()).then_some(name)
    };
    for raw in src.lines() {
        let line = raw.trim();
        if line.starts_with('#') {
            continue;
        }
        let opens = line.ends_with(" do") || line.contains(" do |") || line.contains(" do ") && !line.contains(" end");
        if let Some(rest) = line.strip_prefix("namespace ")
            && let Some(ns) = name_of(rest)
        {
            namespaces.push(ns);
            depth.push(true);
            continue;
        }
        if let Some(rest) = line.strip_prefix("task ").or_else(|| line.strip_prefix("task("))
            && let Some(name) = name_of(rest)
        {
            let full = namespaces.iter().chain([&name]).cloned().collect::<Vec<_>>().join(":");
            if !tasks.contains(&full) {
                tasks.push(full);
            }
        }
        if line.contains("Rake::TestTask.new") || line.contains("RSpec::Core::RakeTask.new") {
            let name = name_of(line.split_once(".new").map(|(_, r)| r.trim_start_matches(['(', ' '])).unwrap_or(""))
                .unwrap_or_else(|| if line.contains("RSpec") { "spec".into() } else { "test".into() });
            let full = namespaces.iter().chain([&name]).cloned().collect::<Vec<_>>().join(":");
            if !tasks.contains(&full) {
                tasks.push(full);
            }
        }
        if opens && !line.starts_with("namespace ") {
            depth.push(false);
        }
        if (line == "end" || line.starts_with("end ") || line.starts_with("end#")) && depth.pop() == Some(true) {
            namespaces.pop();
        }
    }
    tasks
}

/// `bundle exec <tool>` when the project has a Gemfile, else the bare tool.
fn ruby_tool(root: &Path, tool: &str) -> (String, Vec<String>) {
    if root.join("Gemfile").is_file() {
        ("bundle".into(), vec!["exec".into(), tool.into()])
    } else {
        (tool.into(), Vec::new())
    }
}

fn ruby_config(
    id: String,
    name: String,
    kind: &str,
    (command, mut args): (String, Vec<String>),
    extra: &[&str],
) -> RunConfig {
    args.extend(extra.iter().map(|a| (*a).to_owned()));
    let mut c = config(id, name, kind, &command, &[]);
    c.args = args;
    c
}

/// Loads the test files of the directories (or files) named in `ARGV`, default `test`, the way `rake test`
/// does; options such as `-v` stay in `ARGV` for Minitest.
const MINITEST_RUNNER: &str = r#"paths, opts = ARGV.partition { |a| !a.start_with?("-") }; ARGV.replace(opts); (paths.empty? ? ["test"] : paths).flat_map { |d| File.file?(d) ? [d] : Dir[File.join(d, "**", "{*_test,test_*}.rb")] }.sort.each { |f| require File.expand_path(f) }"#;

fn uses_rspec(root: &Path) -> bool {
    root.join("spec").is_dir()
        || root.join(".rspec").is_file()
        || read(&root.join("Gemfile")).is_some_and(|g| g.contains("rspec"))
}

fn ruby_project(root: &Path) -> bool {
    let markers = ["Gemfile", "Rakefile", "rakefile", "Rakefile.rb", ".ruby-version", "config.ru"];
    let gemspec = fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .any(|e| e.path().extension().is_some_and(|x| x == "gemspec"));
    gemspec || markers.iter().any(|m| root.join(m).is_file())
}

fn detect_ruby(root: &Path, out: &mut Vec<RunConfig>) {
    if !ruby_project(root) {
        return;
    }
    if root.join("bin/rails").is_file() {
        let mut c = ruby_config(
            "rails:server".into(),
            "rails server".into(),
            "ruby",
            ("ruby".into(), Vec::new()),
            &["bin/rails", "server"],
        );
        c = c.debug("rdbg");
        c.extras.folder = Some("Rails".into());
        out.push(c);
    }
    if let Some(rakefile) = first_existing(root, &["Rakefile", "rakefile", "Rakefile.rb"])
        && let Some(src) = read(&rakefile)
    {
        for task in rake_tasks(&src) {
            let mut c =
                ruby_config(format!("rake:{task}"), format!("rake {task}"), "rake", ruby_tool(root, "rake"), &[&task]);
            if task == "test" || task == "spec" || task.ends_with(":test") || task.ends_with(":spec") {
                c = c.test();
            }
            c = c.debug("rdbg");
            c.extras.folder = Some("Rake".into());
            out.push(c);
        }
    }
    if uses_rspec(root) {
        out.push(
            ruby_config("rspec".into(), "rspec".into(), "rspec", ruby_tool(root, "rspec"), &[]).test().debug("rdbg"),
        );
    } else if root.join("test").is_dir() && !out.iter().any(|c| c.id == "rake:test") {
        // Minitest / Test::Unit without a `test` Rake task: load every test file under `test/`.
        let mut args = Vec::new();
        for dir in ["lib", "test"] {
            if root.join(dir).is_dir() {
                args.push(format!("-I{dir}"));
            }
        }
        args.extend(["-e".to_owned(), MINITEST_RUNNER.to_owned(), "test".to_owned()]);
        let extra: Vec<&str> = args.iter().map(String::as_str).collect();
        out.push(
            ruby_config("minitest".into(), "minitest".into(), "ruby", ruby_tool(root, "ruby"), &extra)
                .test()
                .debug("rdbg"),
        );
    }
}

// ---------------------------------------------------------------- make / just

pub(crate) fn make_targets(src: &str) -> Vec<String> {
    let mut targets = Vec::new();
    let mut in_define = false;
    for line in src.lines() {
        let trimmed = line.trim();
        if in_define {
            if trimmed.starts_with("endef") {
                in_define = false;
            }
            continue;
        }
        if trimmed.starts_with("define ") || trimmed == "define" {
            in_define = true;
            continue;
        }
        if line.starts_with('\t') || line.starts_with(' ') || trimmed.starts_with('#') {
            continue;
        }
        let Some(colon) = line.find(':') else { continue };
        let head = &line[..colon];
        let after = &line[colon + 1..];
        // Variable assignments: `A := b`, `A ::= b`, `A = b:c`, `A ?= b`.
        if after.starts_with('=') || after.starts_with(":=") || head.contains('=') {
            continue;
        }
        if head.starts_with("export ") || head.starts_with("override ") || head.starts_with("include ") {
            continue;
        }
        for target in head.split_whitespace() {
            let special = target.starts_with('.') || target.contains(['%', '$', '/', '\\', '(', ')']);
            if !special && !targets.iter().any(|t| t == target) {
                targets.push(target.to_owned());
            }
        }
    }
    targets
}

fn detect_make(root: &Path, out: &mut Vec<RunConfig>) {
    let Some(path) = first_existing(root, &["GNUmakefile", "Makefile", "makefile"]) else { return };
    let Some(src) = read(&path) else { return };
    for target in make_targets(&src) {
        let mut c = config(format!("make:{target}"), format!("make {target}"), "make", "make", &[&target]);
        if matches!(target.as_str(), "test" | "check") {
            c = c.test();
        }
        out.push(c);
    }
}

pub(crate) fn just_recipes(src: &str) -> Vec<String> {
    let mut recipes = Vec::new();
    let mut private_attr = false;
    for line in src.lines() {
        if line.starts_with([' ', '\t']) {
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') {
            private_attr |= trimmed.contains("private");
            continue;
        }
        let is_private = std::mem::take(&mut private_attr);
        let keyword = trimmed.split_whitespace().next().unwrap_or_default();
        if matches!(keyword, "set" | "alias" | "export" | "import" | "mod" | "import?" | "mod?") {
            continue;
        }
        let body = trimmed.trim_start_matches('@');
        let name_len = body.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-')).unwrap_or(body.len());
        let name = &body[..name_len];
        if name.is_empty() || !name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
            continue;
        }
        let rest = &body[name_len..];
        let Some(colon) = rest.find(':') else { continue };
        if rest[colon + 1..].starts_with('=')
            || rest[..colon].contains(":=")
            || rest[..colon].trim_start().starts_with('=')
        {
            continue;
        }
        if !is_private && !name.starts_with('_') && !recipes.iter().any(|r| r == name) {
            recipes.push(name.to_owned());
        }
    }
    recipes
}

// ---------------------------------------------------------------- godot

// ---------------------------------------------------------------- unreal

/// The kind of a configuration that runs a program built by an Unreal Engine project.
const UNREAL_PROGRAM: &str = "unreal-program";

/// Unreal Engine projects (`.uproject`) run through the engine's editor executable, which reads
/// its start-up mode from the command line: no flag is the editor, `-game` the game and `-server`
/// a dedicated server. All three exist for every project, blueprint-only ones included, because
/// the mode is decided at start-up rather than built. A project with C++ code can also run the
/// game, client and server programs it builds.
fn detect_unreal(root: &Path, search: &Search, out: &mut Vec<RunConfig>) {
    detect_projects_matching(
        root,
        |dir| ide_workspace::unreal::project_file(dir).is_some(),
        |dir, out| detect_one_unreal(dir, &search.unreal, out),
        search,
        out,
    );
}

/// One Unreal project: the editor, the game and a dedicated server, all run by the same
/// `UnrealEditor.exe` and differing only in the flag.
fn detect_one_unreal(root: &Path, settings: &UnrealSettings, out: &mut Vec<RunConfig>) {
    let Some(info) = ide_workspace::unreal::detect(root) else { return };
    // Detection already resolved the engine; a project without one offers nothing to run.
    let Some(found) = info.engine.as_ref() else {
        tracing::debug!("no Unreal Engine installation for {}", root.display());
        return;
    };
    let engine =
        ide_workspace::unreal::engine::EngineInstall { id: found.id.clone(), root: PathBuf::from(&found.root) };
    let Some(project) = ide_workspace::unreal::project_file(root) else { return };
    let declared = targets::declared(root);
    let editor_target = ide_workspace::unreal::editor_target(root)
        .and_then(|name| declared.iter().find(|t| t.name == name))
        .map(|target| targets::startable(&engine.root, target.clone(), settings));
    let program = |choice: &targets::Choice| targets::program(root, &engine.root, choice);
    // A Blueprint project has nothing to compile before it starts.
    let editor = editor_target.as_ref().map_or_else(|| engine.editor(), program);
    // The editor's path is the Windows one: an engine found elsewhere has no such file.
    if !cfg!(windows) && !editor.is_file() {
        return;
    }
    out.extend(unreal_configs(&project, &editor.to_string_lossy(), !declared.is_empty()));
    let platform = [targets::HOST_PLATFORM.to_owned()];
    let runs = |t: &targets::Target| {
        !matches!(t.kind, TargetKind::Editor | TargetKind::Program)
            && !targets::buildable(&engine.root, t.kind, &platform).is_empty()
    };
    for target in declared.into_iter().filter(runs) {
        let choice = targets::startable(&engine.root, target, settings);
        out.push(unreal_program(&project, &choice.target.name, &program(&choice)));
    }
}

/// A game, client or server program of the project. It only loads cooked content.
fn unreal_program(project: &Path, target: &str, program: &Path) -> RunConfig {
    let program = program.to_string_lossy();
    let mut config = config(format!("unreal:target:{target}"), target, UNREAL_PROGRAM, &program, &[]).debug("lldb-dap");
    let task =
        |kind: &str| crate::BeforeLaunchTask { kind: kind.into(), target: target.to_owned(), ..Default::default() };
    config.extras.before_launch = vec![task("unrealBuild"), task("unrealCook")];
    config.extras.params.insert("project".into(), project.to_string_lossy().into_owned());
    config.extras.params.insert("target".into(), target.to_owned());
    config
}

/// Starts saved Unreal Engine configurations with the program of the configuration chosen now
/// (`UnrealEditor-Win64-DebugGame.exe`), unless they name one of their own.
pub(crate) fn refresh_saved_unreal(saved: &mut [RunConfig], detected: &[RunConfig]) {
    let project = |c: &RunConfig| match c.kind.as_str() {
        "unreal" => c.args.iter().find(|a| ide_workspace::unreal::is_project_file(Path::new(a))).cloned(),
        UNREAL_PROGRAM => c.extras.params.get("project").cloned(),
        _ => None,
    };
    let split = |command: &str| {
        let at = command.rfind(['/', '\\']).map_or(0, |i| i + 1);
        let name = command[at..].trim_end_matches(".exe").to_owned();
        let base = name.split(&format!("-{}-", targets::HOST_PLATFORM)).next().unwrap_or_default().to_owned();
        (command[..at].replace('\\', "/").to_lowercase(), name.ends_with("-Cmd"), base)
    };
    for config in saved {
        let Some(path) = project(config) else { continue };
        let same = |d: &&RunConfig| {
            d.kind == config.kind
                && project(d).as_ref() == Some(&path)
                && d.extras.params.get("target") == config.extras.params.get("target")
                && split(&d.command) == split(&config.command)
        };
        if let Some(fresh) = detected.iter().find(same) {
            config.command.clone_from(&fresh.command);
        }
    }
}

/// The editor, the game and a dedicated server: the three start-up modes the engine documents,
/// all run by `UnrealEditor.exe` and differing only in the flag.
fn unreal_configs(project: &Path, editor: &str, builds: bool) -> Vec<RunConfig> {
    let project = project.to_string_lossy().into_owned();
    [
        ("unreal:editor", "Unreal Editor", None),
        ("unreal:game", "Unreal Game", Some("-game")),
        ("unreal:server", "Unreal Server", Some("-server")),
    ]
    .into_iter()
    .map(|(id, name, flag)| {
        let args: Vec<&str> = std::iter::once(project.as_str()).chain(flag).collect();
        let mut config = config(id.to_owned(), name, "unreal", editor, &args).debug("lldb-dap");
        if builds {
            config
                .extras
                .before_launch
                .push(crate::BeforeLaunchTask { kind: "unrealBuild".into(), ..Default::default() });
        }
        config
    })
    .collect()
}

// ---------------------------------------------------------------- rebar3 / mix / gleam

/// rebar3 (Erlang): the shell with the applications started, the EUnit tests and, with
/// `*_SUITE.erl` suites, Common Test. A `rebar3` script in the project wins over the PATH.
fn detect_rebar(root: &Path, out: &mut Vec<RunConfig>) {
    let rebar = wrapper(root, "rebar3", "rebar3.cmd", "rebar3");
    out.push(config("rebar3:shell", "rebar3 shell", "rebar3", &rebar, &["shell"]));
    out.push(config("rebar3:eunit", "rebar3 eunit", "rebar3", &rebar, &["eunit"]).test());
    let suites = |dir: &Path| {
        fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().ends_with("_SUITE.erl"))
    };
    let mut apps = ide_core::project_roots::children(&root.join("apps"))
        .into_iter()
        .chain(ide_core::project_roots::children(&root.join("lib")));
    if suites(&root.join("test")) || apps.any(|app| suites(&app.join("test"))) {
        out.push(config("rebar3:ct", "rebar3 ct", "rebar3", &rebar, &["ct"]).test());
    }
}

/// Mix (Elixir): the application in IEx (`phx.server` for Phoenix) and its ExUnit tests.
fn detect_mix(root: &Path, out: &mut Vec<RunConfig>) {
    let phoenix = read(&root.join("mix.exs")).is_some_and(|src| src.contains("{:phoenix,"));
    if phoenix {
        out.push(config("mix:phx.server", "iex -S mix phx.server", "mix", "iex", &["-S", "mix", "phx.server"]));
    } else {
        out.push(config("mix:iex", "iex -S mix", "mix", "iex", &["-S", "mix"]));
    }
    out.push(config("mix:test", "mix test", "mix", "mix", &["test"]).test());
}

/// Gleam: `gleam run` when the main module (`src/<name>.gleam`) defines `pub fn main`, and
/// `gleam test`.
fn detect_gleam(root: &Path, out: &mut Vec<RunConfig>) {
    static MAIN: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?m)^pub\s+fn\s+main\s*\(").unwrap());
    let name = read_toml(&root.join("gleam.toml")).and_then(|t| t.get("name")?.as_str().map(str::to_owned));
    if let Some(name) = name {
        let source = format!("src/{name}.gleam");
        if read(&root.join(&source)).is_some_and(|src| MAIN.is_match(&src)) {
            let mut run = config("gleam:run", "gleam run", "gleam", "gleam", &["run"]);
            run.extras.params.insert("source".into(), source);
            out.push(run);
        }
    }
    out.push(config("gleam:test", "gleam test", "gleam", "gleam", &["test"]).test());
}

/// sbt (Scala): `sbt run` and `sbt test` on the build's root project, with the build's
/// own launcher script when it has one. Other tasks run from the sbt tool window.
fn detect_sbt(root: &Path, out: &mut Vec<RunConfig>) {
    let sbt = wrapper(root, "sbt", "sbt.bat", "sbt");
    out.push(config("sbt:run", "sbt run", "sbt", &sbt, &["run"]));
    out.push(config("sbt:test", "sbt test", "sbt", &sbt, &["test"]).test());
}

/// Godot projects (`project.godot`) at the root or one level down: "Godot Project"
/// runs the main scene (`godot --path .`), debuggable through the editor's adapter.
fn detect_godot(root: &Path, search: &Search, out: &mut Vec<RunConfig>) {
    let dirs = search.projects(root, false, |dir| dir.join("project.godot").is_file());
    for dir in dirs {
        let rel = relative(root, &dir);
        let (id, name, cwd) = if rel.as_os_str().is_empty() {
            ("godot:project".to_owned(), "Godot Project".to_owned(), None)
        } else {
            let r = rel.to_string_lossy();
            (format!("godot:project:{r}"), format!("Godot Project ({r})"), Some(rel.clone()))
        };
        out.push(config(id, name, "godot", "godot", &["--path", "."]).debug("godot").in_dir(cwd));
    }
}

/// A Flutter app: depends on the SDK and has the conventional entry point (packages have none).
fn is_flutter_app(root: &Path) -> bool {
    root.join("lib/main.dart").is_file()
        && read(&root.join("pubspec.yaml")).is_some_and(|pubspec| pubspec.contains("sdk: flutter"))
}

/// Whether the project at `root` lists no detected configuration of `kind`: like IDEA, a project
/// shows the defaults of its type. A Flutter app has `android/` Gradle builds, CMake projects in
/// `linux/` and `windows/`, Xcode projects in `ios/` and `macos/`, and often a `justfile` or
/// `Makefile`, that are not its run configurations; they stay available to add.
pub(crate) fn hides_detected_kind(root: &Path, kind: &str) -> bool {
    (matches!(kind, "gradle" | "just" | "make" | "xcode") || kind == "cmake" || kind.starts_with("cmake-"))
        && is_flutter_app(root)
}

fn detect_flutter(root: &Path, out: &mut Vec<RunConfig>) {
    if is_flutter_app(root) {
        out.push(
            config("flutter:run", "flutter run", "flutter", "flutter", &["run", "-t", "lib/main.dart"]).debug("dart"),
        );
    }
}

fn detect_just(root: &Path, out: &mut Vec<RunConfig>) {
    let Some(path) = first_existing(root, &["justfile", "Justfile", ".justfile"]) else { return };
    let Some(src) = read(&path) else { return };
    for recipe in just_recipes(&src) {
        let mut c = config(format!("just:{recipe}"), format!("just {recipe}"), "just", "just", &[&recipe]);
        if recipe == "test" {
            c = c.test();
        }
        out.push(c);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_unreal_project_offers_the_editor_the_game_and_a_dedicated_server() {
        let configs = unreal_configs(Path::new("/p/Game.uproject"), "UE/UnrealEditor.exe", true);
        assert!(configs.iter().all(|c| c.extras.before_launch.iter().map(|t| t.kind.as_str()).eq(["unrealBuild"])));
        let blueprints = unreal_configs(Path::new("/p/Game.uproject"), "UE/UnrealEditor.exe", false);
        assert!(blueprints.iter().all(|c| c.extras.before_launch.is_empty()));
        let listed: Vec<(&str, &str)> = configs.iter().map(|c| (c.id.as_str(), c.name.as_str())).collect();
        assert_eq!(
            listed,
            [("unreal:editor", "Unreal Editor"), ("unreal:game", "Unreal Game"), ("unreal:server", "Unreal Server"),]
        );
        assert_eq!(configs[0].args, ["/p/Game.uproject"]);
        assert_eq!(configs[1].args, ["/p/Game.uproject", "-game"]);
        assert_eq!(configs[2].args, ["/p/Game.uproject", "-server"]);
        assert!(configs.iter().all(|c| c.command == "UE/UnrealEditor.exe" && c.cwd.is_none()));
        assert!(configs.iter().all(|c| c.debug_adapter.as_deref() == Some("lldb-dap") && c.kind == "unreal"));
    }

    #[test]
    fn an_unreal_project_runs_the_programs_its_engine_can_build() {
        let temp = tempfile::tempdir().unwrap();
        let engine = temp.path().join("UE");
        let root = engine.join("Probe");
        let write = |path: PathBuf, text: &str| {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        };
        write(engine.join("Engine/Build/Build.version"), "{}");
        write(engine.join("Engine/Binaries/Win64/UnrealEditor.exe"), "");
        write(engine.join("Engine/Binaries/Win64/UnrealEditor-Win64-DebugGame.exe"), "");
        write(root.join("Probe.uproject"), "{}");
        for (name, kind) in [("Probe", "Game"), ("ProbeEditor", "Editor"), ("ProbeServer", "Server")] {
            write(root.join(format!("Source/{name}.Target.cs")), &format!("Type = TargetType.{kind};"));
        }
        let detect = |configuration: &str| {
            let mut out = Vec::new();
            let settings = UnrealSettings { configuration: configuration.into(), ..Default::default() };
            detect_one_unreal(&root, &settings, &mut out);
            out
        };
        let name = |c: &RunConfig| c.command.rsplit(['/', '\\']).next().unwrap().to_owned();
        let listed =
            |configs: &[RunConfig]| configs.iter().map(|c| format!("{}={}", c.id, name(c))).collect::<Vec<_>>();
        let game = detect("DebugGame");
        assert_eq!(listed(&game)[0], "unreal:editor=UnrealEditor-Win64-DebugGame.exe");
        assert_eq!(listed(&game)[3], "unreal:target:Probe=Probe-Win64-DebugGame.exe");
        assert_eq!(listed(&game)[4], "unreal:target:ProbeServer=ProbeServer-Win64-DebugGame.exe");
        let shipping = detect("Shipping");
        assert_eq!(listed(&shipping)[0], "unreal:editor=UnrealEditor.exe");
        assert_eq!(listed(&shipping)[3], "unreal:target:Probe=Probe-Win64-Shipping.exe");
        let tasks = shipping[3].extras.before_launch.iter().map(|t| (t.kind.as_str(), t.target.as_str()));
        assert!(tasks.eq([("unrealBuild", "Probe"), ("unrealCook", "Probe")]));

        let mut saved = [shipping[0].clone(), shipping[3].clone(), shipping[0].clone()];
        saved[2].command = saved[2].command.replace("UnrealEditor.exe", "UnrealEditor-Cmd.exe");
        refresh_saved_unreal(&mut saved, &game);
        assert_eq!(
            saved.each_ref().map(name),
            ["UnrealEditor-Win64-DebugGame.exe", "Probe-Win64-DebugGame.exe", "UnrealEditor-Cmd.exe"]
        );

        write(engine.join("Engine/Build/InstalledBuild.txt"), "");
        assert_eq!(detect("").len(), 3);
    }

    #[test]
    fn dependency_and_build_folders_contribute_no_configurations() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let write = |path: &str, text: &str| {
            let path = root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        };
        let scheme = fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures/xcode/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme"),
        )
        .unwrap();
        let package = "// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(\n    name: \"Tool\",\n    products: [.executable(name: \"tool\", targets: [\"Tool\"])],\n    targets: [.executableTarget(name: \"Tool\")]\n)\n";
        write("App.xcodeproj/xcshareddata/xcschemes/App.xcscheme", &scheme);
        write("Packages/Tool/Package.swift", package);
        write("SourcePackages/checkouts/lib/Rakefile", "task :build do\nend\n");
        write("SourcePackages/checkouts/lib/Package.swift", package);
        write("Pods/Pods.xcodeproj/xcshareddata/xcschemes/Pod.xcscheme", &scheme);
        write("Carthage/Checkouts/lib/Makefile", "all:\n\ttrue\n");
        write("DerivedData/App/SourcePackages/checkouts/lib/Package.swift", package);
        let mut ids: Vec<_> = detect(root).into_iter().map(|c| c.id).collect();
        ids.sort();
        assert_eq!(
            ids,
            ["swiftpm:run:tool:Packages/Tool", "xcode:run:App.xcodeproj:App", "xcode:test:App.xcodeproj:App"]
        );
    }

    #[test]
    fn a_flutter_app_hides_the_detected_gradle_just_and_make_configurations() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let write = |path: &str, text: &str| {
            let path = root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        };
        write("pubspec.yaml", "dependencies:\n  flutter:\n    sdk: flutter\n");
        write("lib/main.dart", "void main() {}\n");
        write("android/settings.gradle", "include ':app'\n");
        write("android/build.gradle", "// android\n");
        write("justfile", "build:\n\ttrue\n");
        write("Makefile", "all:\n\ttrue\n");
        write(
            "linux/CMakeLists.txt",
            "cmake_minimum_required(VERSION 3.10)\nproject(runner LANGUAGES CXX)\nadd_executable(app main.cc)\n",
        );
        let detected: Vec<_> = detect(root);
        assert!(detected.iter().any(|c| c.kind.starts_with("cmake")));
        assert!(detected.iter().any(|c| c.kind == "gradle"));
        assert!(detected.iter().any(|c| c.kind == "just"));
        assert!(detected.iter().any(|c| c.kind == "make"));
        let listed: Vec<_> =
            detected.iter().filter(|c| !hides_detected_kind(root, &c.kind)).map(|c| c.id.as_str()).collect();
        assert_eq!(listed, ["flutter:run"]);
    }

    #[test]
    fn other_projects_keep_their_gradle_just_and_make_configurations() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("Makefile"), "all:\n\ttrue\n").unwrap();
        assert!(!hides_detected_kind(dir.path(), "make"));
        // A Dart package has no `lib/main.dart` entry point, so it is not a Flutter app.
        fs::write(dir.path().join("pubspec.yaml"), "dependencies:\n  flutter:\n    sdk: flutter\n").unwrap();
        assert!(!hides_detected_kind(dir.path(), "make"));
    }

    fn write_file(root: &Path, path: &str, text: &str) {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn unittest_detection_ignores_more_than_fifty_non_test_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write_file(root, "pyproject.toml", "[project]\nname = \"x\"\n");
        write_file(root, "tests/__pycache__/test_cached.cpython-312.pyc", "");
        write_file(root, "tests/conftest.py", "");
        for i in 0..60 {
            write_file(root, &format!("tests/fixture_{i:02}.txt"), "");
            write_file(root, &format!("tests/helper_{i:02}.py"), "");
        }
        write_file(root, "tests/test_app.py", "import unittest\n\nclass T(unittest.TestCase):\n    pass\n");
        assert!(uses_unittest(root));
        assert!(!uses_pytest(root));
        let ids: Vec<_> = detect(root).into_iter().map(|c| c.id).collect();
        assert_eq!(ids, vec!["unittest".to_owned()]);
    }

    #[test]
    fn a_pytest_import_wins_over_unittest_after_many_non_test_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write_file(root, "pyproject.toml", "[project]\nname = \"x\"\n");
        write_file(root, "tests/conftest.py", "");
        for i in 0..60 {
            write_file(root, &format!("tests/fixture_{i:02}.txt"), "");
        }
        write_file(root, "tests/test_a.py", "import unittest\n");
        write_file(root, "tests/test_b.py", "import pytest\n");
        assert!(!uses_unittest(root));
        let ids: Vec<_> = detect(root).into_iter().map(|c| c.id).collect();
        assert_eq!(ids, vec!["pytest".to_owned()]);
    }

    #[test]
    fn runner_environments_detect_pytest_from_declared_dependencies() {
        const POETRY: &str = "[tool.poetry]\nname = \"x\"\n[tool.poetry.group.dev.dependencies]\npytest = \"^8\"\n";
        const PDM: &str = "[tool.pdm]\nname = \"x\"\n[tool.pdm.dev-dependencies]\ndev = [\"pytest\"]\n";
        for (runner, lock, pyproject) in [
            ("uv", "uv.lock", "[project]\nname = \"x\"\ndependencies = [\"pytest\"]\n"),
            ("poetry", "poetry.lock", POETRY),
            ("pdm", "pdm.lock", PDM),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            write_file(root, "pyproject.toml", pyproject);
            write_file(root, lock, "");
            let configs = detect(root);
            let pytest = configs.iter().find(|c| c.id == "pytest").expect("pytest config");
            assert_eq!(pytest.command.as_str(), runner);
            assert_eq!(pytest.args.iter().map(String::as_str).collect::<Vec<_>>(), ["run", "pytest"]);
            assert!(pytest.is_test);
        }
    }

    #[test]
    fn a_runner_environment_with_unittest_tests_stays_unittest() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write_file(root, "pyproject.toml", "[project]\nname = \"x\"\n");
        write_file(root, "uv.lock", "");
        write_file(root, "tests/test_x.py", "import unittest\n");
        let ids: Vec<_> = detect(root).into_iter().map(|c| c.id).collect();
        assert_eq!(ids, vec!["unittest".to_owned()]);
    }

    #[test]
    fn python_console_scripts_from_pyproject_are_run_only_configurations() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write_file(
            root,
            "pyproject.toml",
            r#"[project]
name = "demo"

[project.scripts]
cli = "myapp.cli:main"

[project.gui-scripts]
app = "myapp.gui:run"

[tool.poetry.scripts]
tool = "pkg.mod:run"
helper = { reference = "pkg.mod:Helper.run", type = "console" }
cli = "other.mod:main"
# After `tool` in the table's (sorted) key order, so `tool` is the one offered for this target.
zdrop = "pkg.mod:run"
gui = { reference = "pkg.gui:main", type = "gui" }
bad = "not a target"
url = "https://example.com"
empty = ""
padded = " pkg.mod:run"
broken = { type = "console" }
number = 3
"#,
        );
        let configs = detect(root);
        let listed: Vec<(&str, &str)> = configs.iter().map(|c| (c.id.as_str(), c.name.as_str())).collect();
        assert_eq!(
            listed,
            [
                ("python:script:app", "python app"),
                ("python:script:cli", "python cli"),
                ("python:script:helper", "python helper"),
                ("python:script:tool", "python tool"),
            ]
        );
        let python = if cfg!(windows) { "python" } else { "python3" };
        for c in &configs {
            assert_eq!(c.kind, "python");
            assert_eq!(c.command, python);
            assert_eq!(c.args.len(), 2);
            assert_eq!(c.args[0], "-c");
            assert!(c.detected && !c.is_test);
            assert_eq!(c.debug_adapter, None);
        }
        assert_eq!(
            configs[1].args[1],
            concat!(
                "import importlib, sys; sys.argv[0] = 'cli'; ",
                "fn = importlib.import_module('myapp.cli'); fn = getattr(fn, 'main'); sys.exit(fn())"
            )
        );
        assert_eq!(
            configs[2].args[1],
            concat!(
                "import importlib, sys; sys.argv[0] = 'helper'; ",
                "fn = importlib.import_module('pkg.mod'); fn = getattr(fn, 'Helper'); fn = getattr(fn, 'run'); sys.exit(fn())"
            )
        );
    }

    #[test]
    fn python_console_scripts_use_the_project_venv() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let bin = if cfg!(windows) { "Scripts" } else { "bin" };
        let exe = if cfg!(windows) { "python.exe" } else { "python" };
        let python = format!(".venv/{bin}/{exe}");
        write_file(root, &python, "");
        write_file(
            root,
            "pyproject.toml",
            "[project]\nname = \"demo\"\n\n[project.scripts]\ncli = \"myapp.cli:main\"\n",
        );
        let configs = detect(root);
        let cli = configs.iter().find(|c| c.id == "python:script:cli").expect("cli script");
        assert_eq!(cli.name, "python cli");
        assert_eq!(cli.kind, "python");
        assert_eq!(cli.command, python);
        assert_eq!(
            cli.args,
            [
                "-c".to_owned(),
                concat!(
                    "import importlib, sys; sys.argv[0] = 'cli'; ",
                    "fn = importlib.import_module('myapp.cli'); fn = getattr(fn, 'main'); sys.exit(fn())"
                )
                .to_owned(),
            ]
        );
        assert_eq!(cli.debug_adapter, None);
    }

    #[test]
    fn web_app_assignments_and_factories() {
        assert_eq!(web_app("app = Flask(__name__)\n", "Flask").as_deref(), Some("app"));
        assert_eq!(web_app("import flask\nserver = flask.Flask(__name__)\n", "Flask").as_deref(), Some("server"));
        assert_eq!(web_app("api: FastAPI = FastAPI(title='x')\n", "FastAPI").as_deref(), Some("api"));
        assert_eq!(web_app("FlaskApp = 1\n", "Flask"), None);

        let flask = concat!(
            "from flask import Flask\n\n",
            "def create_app(config=None):\n",
            "    app = Flask(__name__)\n",
            "    app.config.from_object(config)\n",
            "    return app\n",
        );
        assert_eq!(web_app_factory(flask, "Flask"), Some("create_app"));
        assert_eq!(web_app_factory(flask, "FastAPI"), None);

        let app_var = "def make_app():\n    application = Flask(__name__)\n    return application\n";
        assert_eq!(web_app_factory(app_var, "Flask"), Some("make_app"));
        let direct = "import fastapi\n\ndef create_app():\n    return fastapi.FastAPI()\n";
        assert_eq!(web_app_factory(direct, "FastAPI"), Some("create_app"));
        let routed = concat!(
            "def create_app():\n",
            "    app = Flask(__name__)\n",
            "    @app.route('/')\n",
            "    def index():\n",
            "        return 'hi'\n",
            "    return app\n",
        );
        assert_eq!(web_app_factory(routed, "Flask"), Some("create_app"));

        // Other returns, other functions, methods, comments and docstrings don't count.
        assert_eq!(web_app_factory("def create_app():\n    app = Flask(__name__)\n    return None\n", "Flask"), None);
        assert_eq!(web_app_factory("def create_app():\n    return 1\n", "Flask"), None);
        assert_eq!(web_app_factory("def helper():\n    return Flask(__name__)\n", "Flask"), None);
        let method = "class App:\n    def create_app(self):\n        return Flask(__name__)\n";
        assert_eq!(web_app_factory(method, "Flask"), None);
        assert_eq!(web_app_factory("# def create_app():\n#     return Flask(__name__)\n", "Flask"), None);
        let docstring = "doc = \"\"\"\ndef create_app():\n    return Flask(__name__)\n\"\"\"\n";
        assert_eq!(web_app_factory(docstring, "Flask"), None);
        let other_branch = concat!(
            "def create_app(fail=False):\n",
            "    app = Flask(__name__)\n",
            "    if fail:\n",
            "        return\n",
            "    return app\n",
        );
        assert_eq!(web_app_factory(other_branch, "Flask"), None);
        let docstring_body = concat!(
            "def create_app():\n",
            "    \"\"\"\n",
            "    return Flask(__name__)\n",
            "    \"\"\"\n",
            "    return None\n",
        );
        assert_eq!(web_app_factory(docstring_body, "Flask"), None);
    }
}
