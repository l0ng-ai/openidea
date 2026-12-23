//! Find the program a build tool started, from its executable and at most four levels
//! of children. A missing or ambiguous match stays pending. To add a tool, implement
//! Launcher and register it in LAUNCHERS.

use crate::{RunConfig, process::Invocation, wrap::program_name};
use ide_workspace::memory::ProcessTable;
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use LaunchedTarget::*;

const MAX_DEPTH: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LaunchedTarget {
    Process(u32),
    Pending,
    Unsupported,
    Gone,
}

/// One sampling tick. Failed lookups are cached too.
pub struct ProcessView<'a> {
    table: &'a ProcessTable,
    exe: &'a dyn Fn(u32) -> Option<PathBuf>,
    paths: RefCell<HashMap<u32, Option<PathBuf>>>,
}

impl<'a> ProcessView<'a> {
    pub fn new(table: &'a ProcessTable, exe: &'a dyn Fn(u32) -> Option<PathBuf>) -> Self {
        Self { table, exe, paths: RefCell::default() }
    }

    fn matches(&self, pid: u32, test: impl FnOnce(&Path) -> bool) -> bool {
        self.paths
            .borrow_mut()
            .entry(pid)
            .or_insert_with(|| (self.exe)(pid).map(normalize))
            .as_deref()
            .is_some_and(test)
    }

    fn named(&self, pid: u32, names: &[&str]) -> bool {
        self.matches(pid, |exe| {
            let name = program_name(&exe.to_string_lossy());
            names.iter().any(|n| name.eq_ignore_ascii_case(n))
        })
    }

    fn children(&self, pid: u32) -> impl Iterator<Item = u32> + '_ {
        self.table.children(pid).iter().copied()
    }

    /// A previously selected child must still belong to this run.
    pub fn contains(&self, root: u32, mut pid: u32) -> bool {
        for _ in 0..=MAX_DEPTH {
            let Some(entry) = self.table.get(pid) else { return false };
            if pid == root {
                return true;
            }
            pid = entry.ppid;
        }
        false
    }
}

fn normalize(path: PathBuf) -> PathBuf {
    if let Some(s) = path.to_str()
        && s.as_bytes().get(1) == Some(&b':')
    {
        return s.replace('\\', "/").to_ascii_lowercase().into();
    }
    path
}

type EnvLookup<'a> = &'a dyn Fn(&str) -> Option<String>;

trait Launcher: Sync {
    fn commands(&self) -> &'static [&'static str];
    fn output_dirs(&self, _config: &RunConfig, _cwd: &Path, _project: &Path, _env: EnvLookup<'_>) -> Vec<PathBuf> {
        Vec::new()
    }
    fn program(&self, view: &ProcessView<'_>, root: u32, launch: &RunLaunch, state: &mut WalkState) -> LaunchedTarget;
}

static LAUNCHERS: &[&dyn Launcher] = &[&Cargo, &Npm, &GoRun, &Dotnet, &Gradle, &Maven];

/// The run's launcher, output paths and wrappers, fixed at spawn time.
pub struct RunLaunch {
    tool: Option<&'static dyn Launcher>,
    outputs: Vec<PathBuf>,
    shell: bool,
    shim: Option<String>,
}

/// Observations from the previous tick of a single run.
#[derive(Debug, Default)]
pub struct WalkState {
    npm_child: Option<(u32, u32)>,
}

impl RunLaunch {
    #[cfg(any(windows, test))]
    pub(crate) fn bypassed(mut self) -> Self {
        self.shim = None;
        self
    }

    /// Build a launch for a configuration outside the process manager (tests and benchmarks).
    #[doc(hidden)]
    pub fn for_config(config: &RunConfig, root: &Path) -> Self {
        let cwd = crate::wrap::run_dir(root, config);
        let env = crate::resolved_env(root, config).expect("resolve test launch environment");
        pick_launch(&crate::process::invocation(config, &cwd), config, &cwd, root, &|key| env.get(key).cloned())
    }
}

pub(crate) fn pick_launch(
    inv: &Invocation,
    config: &RunConfig,
    cwd: &Path,
    project: &Path,
    env: EnvLookup<'_>,
) -> RunLaunch {
    let command = if inv.shell {
        inv.display.split_whitespace().next().unwrap_or_default()
    } else if inv.program == Path::new("/bin/sh") && inv.args.first().is_some_and(|s| !s.starts_with('-')) {
        &inv.args[0]
    } else {
        inv.program.to_str().unwrap_or_default()
    };
    let name = program_name(command).to_ascii_lowercase();
    let tool = LAUNCHERS.iter().copied().find(|tool| tool.commands().contains(&name.as_str()));
    let outputs = tool
        .map(|tool| {
            let cwd = normalize(cwd.to_owned());
            let project = normalize(project.to_owned());
            let lookup = |key: &str| env(key).filter(|value| !value.is_empty());
            tool.output_dirs(config, &cwd, &project, &lookup).into_iter().map(normalize).collect()
        })
        .unwrap_or_default();
    let shim = (!inv.shell
        && (cfg!(windows) || command.as_bytes().get(1) == Some(&b':'))
        && command.rsplit(['/', '\\']).nth(1).is_some_and(|dir| dir.eq_ignore_ascii_case("shims")))
    .then_some(name);
    RunLaunch { tool, outputs, shell: inv.shell, shim }
}

pub fn launched_target(view: &ProcessView<'_>, root: u32, launch: &RunLaunch, state: &mut WalkState) -> LaunchedTarget {
    if view.table.get(root).is_none() {
        *state = WalkState::default();
        return Gone;
    }
    match launch.tool {
        Some(tool) => tool.program(view, root, launch, state),
        None if launch.shell => Unsupported,
        None => match &launch.shim {
            Some(tool) => only(view.children(root).filter(|&pid| view.named(pid, &[tool]))).map_or(Pending, Process),
            None => Process(root),
        },
    }
}

fn only(mut matches: impl Iterator<Item = u32>) -> Option<u32> {
    let first = matches.next()?;
    matches.next().is_none().then_some(first)
}

fn one_in_outputs(
    view: &ProcessView<'_>,
    root: u32,
    outputs: &[PathBuf],
    shape: impl Fn(&[&str]) -> bool,
) -> LaunchedTarget {
    one_matching(view, root, |exe| {
        outputs.iter().any(|dir| {
            let Ok(relative) = exe.strip_prefix(dir) else { return false };
            let Some(parts) = relative.iter().map(|p| p.to_str()).collect::<Option<Vec<_>>>() else {
                return false;
            };
            shape(&parts)
        })
    })
}

fn one_matching(view: &ProcessView<'_>, root: u32, matches: impl Fn(&Path) -> bool) -> LaunchedTarget {
    let mut level = vec![root];
    let mut found = None;
    for depth in 0..=MAX_DEPTH {
        for &pid in &level {
            if view.matches(pid, &matches) && found.replace(pid).is_some() {
                return Pending;
            }
        }
        if level.is_empty() || depth == MAX_DEPTH {
            break;
        }
        level = level.into_iter().flat_map(|pid| view.children(pid)).collect();
    }
    found.map_or(Pending, Process)
}

fn option<'a>(config: &'a RunConfig, flag: &str) -> Option<&'a str> {
    let mut args = config.args.iter().map(String::as_str).take_while(|arg| *arg != "--");
    while let Some(arg) = args.next() {
        if arg == flag {
            return args.next();
        }
        if let Some(value) = arg.strip_prefix(flag).and_then(|rest| rest.strip_prefix('=')) {
            return Some(value);
        }
    }
    None
}

struct Cargo;
impl Launcher for Cargo {
    fn commands(&self) -> &'static [&'static str] {
        &["cargo"]
    }

    fn output_dirs(&self, config: &RunConfig, cwd: &Path, project: &Path, env: EnvLookup<'_>) -> Vec<PathBuf> {
        if let Some(dir) = option(config, "--target-dir")
            .map(str::to_owned)
            .or_else(|| env("CARGO_TARGET_DIR"))
            .or_else(|| env("CARGO_BUILD_TARGET_DIR"))
        {
            return vec![cwd.join(dir)];
        }
        if !cwd.starts_with(project) {
            return vec![cwd.join("target")];
        }
        cwd.ancestors().take_while(|dir| dir.starts_with(project)).map(|dir| dir.join("target")).collect()
    }

    fn program(&self, view: &ProcessView<'_>, root: u32, launch: &RunLaunch, _: &mut WalkState) -> LaunchedTarget {
        one_in_outputs(view, root, &launch.outputs, |parts| match parts {
            [_, _] | [_, "examples", _] => true,
            [triple, profile, _] | [triple, profile, "examples", _] => {
                triple.contains('-') && !matches!(*profile, "build" | "deps" | "incremental" | ".fingerprint")
            }
            _ => false,
        })
    }
}

struct Npm;
impl Launcher for Npm {
    fn commands(&self) -> &'static [&'static str] {
        &["npm", "pnpm", "yarn"]
    }

    fn program(&self, view: &ProcessView<'_>, root: u32, _: &RunLaunch, state: &mut WalkState) -> LaunchedTarget {
        let previous = state.npm_child.take();
        let shell = |pid| view.named(pid, &["sh", "dash", "bash", "cmd"]);
        let npm = if shell(root) {
            let Some(node) = only(view.children(root).filter(|&pid| view.named(pid, &["node"]))) else {
                return Pending;
            };
            node
        } else if view.named(root, &["node", "npm", "pnpm", "yarn"]) {
            root
        } else {
            return Pending;
        };
        let child = only(view.children(npm));
        state.npm_child = child.map(|pid| (npm, pid));
        if let Some(script) = only(view.children(npm).filter(|&pid| shell(pid))) {
            only(view.children(script)).map_or(Pending, Process)
        } else if let Some(script) = child
            && previous == state.npm_child
            && view.matches(script, |_| true)
        {
            Process(script)
        } else {
            Pending
        }
    }
}

struct GoRun;

impl Launcher for GoRun {
    fn commands(&self) -> &'static [&'static str] {
        &["go"]
    }

    fn program(&self, view: &ProcessView<'_>, root: u32, _: &RunLaunch, _: &mut WalkState) -> LaunchedTarget {
        let numbered = |part: &str, prefix: &str| {
            part.strip_prefix(prefix).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        };
        one_matching(view, root, |exe| {
            let mut parts = exe.iter().rev().map_while(|part| part.to_str());
            parts.next().is_some()
                && parts.next() == Some("exe")
                && parts.next().is_some_and(|p| numbered(p, "b"))
                && parts.next().is_some_and(|p| numbered(p, "go-build"))
        })
    }
}

struct Dotnet;

impl Launcher for Dotnet {
    fn commands(&self) -> &'static [&'static str] {
        &["dotnet"]
    }

    fn output_dirs(&self, config: &RunConfig, cwd: &Path, _project: &Path, _env: EnvLookup<'_>) -> Vec<PathBuf> {
        let mut dir = cwd.join(option(config, "--project").unwrap_or_default());
        if crate::dotnet::is_project_file(&dir) {
            dir.pop();
        }
        vec![dir.join("bin")]
    }

    fn program(&self, view: &ProcessView<'_>, root: u32, launch: &RunLaunch, _: &mut WalkState) -> LaunchedTarget {
        one_in_outputs(view, root, &launch.outputs, |parts| matches!(parts, [_, _, _] | [_, _, _, _]))
    }
}

struct Gradle;

impl Launcher for Gradle {
    fn commands(&self) -> &'static [&'static str] {
        &["gradle", "gradlew"]
    }

    fn program(&self, _: &ProcessView<'_>, _: u32, _: &RunLaunch, _: &mut WalkState) -> LaunchedTarget {
        // The daemon launches the application outside the client's process tree.
        Unsupported
    }
}

struct Maven;

impl Launcher for Maven {
    fn commands(&self) -> &'static [&'static str] {
        &["mvn", "mvnw"]
    }

    fn program(&self, view: &ProcessView<'_>, root: u32, _launch: &RunLaunch, _: &mut WalkState) -> LaunchedTarget {
        let java_child = |pid| only(view.children(pid).filter(|&child| view.named(child, &["java"])));
        let maven = if view.named(root, &["java"]) {
            Some(root)
        } else if view.named(root, &["cmd"]) {
            java_child(root)
        } else {
            None
        };
        maven.and_then(java_child).map_or(Pending, Process)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_workspace::memory::ProcEntry;

    fn config(command: &str) -> RunConfig {
        crate::import::config("test", "shell", command.into(), Vec::new(), None)
    }

    fn pick(config: &RunConfig, shell: bool, cwd: &str, project: &str) -> RunLaunch {
        let inv = Invocation {
            program: if shell { "/bin/sh".into() } else { config.command.clone().into() },
            args: config.args.clone(),
            shell,
            raw_args: false,
            display: config.command.clone(),
        };
        pick_launch(&inv, config, Path::new(cwd), Path::new(project), &|key| config.env.get(key).cloned())
    }

    fn launch(command: &str) -> RunLaunch {
        pick(&config(command), command.contains(' '), "/work", "/work")
    }

    fn target(launch: &RunLaunch, rows: &[(u32, u32, &str)]) -> LaunchedTarget {
        tick(launch, &mut WalkState::default(), rows)
    }

    fn tick(launch: &RunLaunch, state: &mut WalkState, rows: &[(u32, u32, &str)]) -> LaunchedTarget {
        let table = ProcessTable::from_entries(rows.iter().map(|&(pid, ppid, _)| ProcEntry {
            pid,
            ppid,
            name: "ignored".into(),
        }));
        let exe = |pid| rows.iter().find(|r| r.0 == pid).map(|r| PathBuf::from(r.2));
        launched_target(&ProcessView::new(&table, &exe), 1, launch, state)
    }

    #[test]
    fn only_an_unresolved_windows_shim_adds_a_child() {
        let shim = launch(r"C:\mise\shims\python.exe");
        let rows = [(1, 0, "mise.exe"), (2, 1, "python.exe")];
        assert_eq!(target(&shim, &rows[..1]), Pending);
        assert_eq!(target(&shim, &rows), Process(2));
        assert_eq!(target(&shim, &[(1, 0, "mise.exe"), (2, 1, "helper.exe")]), Pending);
        assert_eq!(target(&shim, &[(1, 0, "mise.exe"), (2, 1, "python.exe"), (3, 1, "python.exe")]), Pending);
        let direct = shim.bypassed();
        assert_eq!(target(&direct, &[(1, 0, "python.exe")]), Process(1));
        let npm = launch(r"C:\mise\shims\npm.exe").bypassed();
        assert_eq!(target(&npm, &[(1, 0, "node.exe"), (2, 1, "cmd.exe"), (3, 2, "node.exe")]), Process(3));
    }

    #[test]
    fn a_missing_root_is_gone() {
        assert_eq!(target(&launch("python"), &[]), Gone);
    }

    #[test]
    fn a_run_without_a_launcher_is_its_own_program() {
        assert_eq!(target(&launch("python"), &[(1, 0, "python"), (2, 1, "other")]), Process(1));
    }

    #[test]
    fn a_shell_line_without_a_launcher_is_unsupported() {
        assert_eq!(target(&launch("./app | tee log"), &[(1, 0, "sh")]), Unsupported);
    }

    #[test]
    fn picks_from_the_spawned_form() {
        for cmd in ["cargo", "cargo run --release", "/usr/bin/cargo", r"C:\tools\CARGO.exe", "npm", "pnpm.cmd", "yarn"]
        {
            assert_eq!(target(&launch(cmd), &[(1, 0, "tool")]), Pending, "{cmd}");
        }
        let inv = Invocation {
            program: "cmd.exe".into(),
            args: vec!["/C".into(), "cargo run".into()],
            shell: true,
            raw_args: true,
            display: "cargo run".into(),
        };
        let launch = pick_launch(&inv, &config("original"), Path::new("/work"), Path::new("/work"), &|_| None);
        assert_eq!(target(&launch, &[(1, 0, "cmd.exe"), (2, 1, "/work/target/debug/app")]), Process(2));
    }

    #[test]
    fn cargo_building_has_no_program_yet() {
        assert_eq!(target(&launch("cargo"), &[(1, 0, "cargo"), (2, 1, "rustc"), (3, 2, "cc")]), Pending);
    }

    #[test]
    fn cargo_after_exec_is_the_program() {
        for exe in [
            "/work/target/debug/app",
            "/work/target/release/examples/app",
            "/work/target/aarch64-apple-darwin/debug/app",
        ] {
            assert_eq!(target(&launch("cargo"), &[(1, 0, exe)]), Process(1), "{exe}");
        }
    }

    #[test]
    fn cargo_through_the_rustup_proxy() {
        let cargo = pick(&config("cargo.exe"), false, r"C:\work", r"C:\work");
        let tree = [(1, 0, "cargo.exe"), (2, 1, "cargo.exe"), (3, 2, r"C:\work\target\debug\app.exe")];
        assert_eq!(target(&cargo, &tree), Process(3));
    }

    #[test]
    fn cargo_in_a_workspace_member_uses_the_root_target() {
        let cargo = pick(&config("cargo"), false, "/projects/work/member", "/projects/work");
        assert_eq!(target(&cargo, &[(1, 0, "/projects/work/target/debug/app")]), Process(1));
        assert_eq!(target(&cargo, &[(1, 0, "/projects/target/debug/app")]), Pending);
    }

    #[test]
    fn cargo_target_dir_from_the_environment() {
        let mut cfg = config("cargo");
        cfg.env.insert("CARGO_TARGET_DIR".into(), "/cache".into());
        let cargo = pick(&cfg, false, "/work", "/work");
        assert_eq!(target(&cargo, &[(1, 0, "/cache/debug/app")]), Process(1));
        cfg.args = vec!["run".into(), "--target-dir".into(), "out".into()];
        let cargo = pick(&cfg, false, "/work", "/work");
        assert_eq!(target(&cargo, &[(1, 0, "/work/out/debug/app")]), Process(1));
        assert_eq!(target(&cargo, &[(1, 0, "/cache/debug/app")]), Pending);
    }

    #[test]
    fn cargo_uses_the_target_dir_from_an_env_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".env"), "CARGO_TARGET_DIR=out\n").unwrap();
        let mut cfg = config("cargo");
        cfg.extras.env_files = vec![".env".into()];
        cfg.extras.include_system_env = false;
        let launch = RunLaunch::for_config(&cfg, dir.path());
        let exe = dir.path().join("out/debug/app");
        assert_eq!(target(&launch, &[(1, 0, exe.to_str().unwrap())]), Process(1));
    }

    #[test]
    fn cargo_inherits_the_project_target_dir_unless_the_environment_is_cleared() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        ide_core::project_env::set(root, vec![("CARGO_TARGET_DIR".into(), Some("shared".into()))]);
        let mut cfg = config("cargo");
        let inherited = RunLaunch::for_config(&cfg, root);
        cfg.extras.include_system_env = false;
        let cleared = RunLaunch::for_config(&cfg, root);
        ide_core::project_env::remove(root);
        let exe = root.join("shared/debug/app");
        let rows = [(1, 0, exe.to_str().unwrap())];
        assert_eq!(target(&inherited, &rows), Process(1));
        assert_eq!(target(&cleared, &rows), Pending);
    }

    #[test]
    fn cargo_falls_back_to_the_build_target_dir() {
        let mut cfg = config("cargo");
        cfg.env.insert("CARGO_BUILD_TARGET_DIR".into(), "build".into());
        for value in [None, Some("")] {
            if let Some(value) = value {
                cfg.env.insert("CARGO_TARGET_DIR".into(), value.into());
            }
            let cargo = pick(&cfg, false, "/work", "/work");
            assert_eq!(target(&cargo, &[(1, 0, "/work/build/debug/app")]), Process(1));
        }
    }

    #[test]
    fn a_build_script_is_never_the_program() {
        for path in ["/work/target/debug/build/x-1/build-script-build", "/work/target/debug/deps/test"] {
            assert_eq!(target(&launch("cargo"), &[(1, 0, "cargo"), (2, 1, path)]), Pending);
        }
    }

    #[test]
    fn a_git_child_during_a_fetch_is_never_measured() {
        let cargo = launch("cargo");
        assert_eq!(target(&cargo, &[(1, 0, "cargo"), (2, 1, "/usr/bin/git")]), Pending);
        assert_eq!(target(&cargo, &[(1, 0, "/work/target/debug/app")]), Process(1));
    }

    #[test]
    fn two_programs_are_not_guessed() {
        let tree = [(1, 0, "cargo"), (2, 1, "/work/target/debug/a"), (3, 1, "/work/target/debug/b")];
        assert_eq!(target(&launch("cargo"), &tree), Pending);
    }

    #[test]
    fn a_walk_is_bounded_and_reads_an_executable_once() {
        let table =
            ProcessTable::from_entries((1..=6).map(|pid| ProcEntry { pid, ppid: pid - 1, name: String::new() }));
        let calls = std::cell::Cell::new(0);
        let exe = |pid| {
            calls.set(calls.get() + 1);
            Some(PathBuf::from(if pid == 6 { "/work/target/debug/app" } else { "cargo" }))
        };
        let view = ProcessView::new(&table, &exe);
        for _ in 0..2 {
            assert_eq!(launched_target(&view, 1, &launch("cargo"), &mut WalkState::default()), Pending);
        }
        assert_eq!(calls.get(), 5);
    }

    #[test]
    fn npm_runs_the_program_under_a_shell() {
        for shell in ["/usr/bin/dash", "/bin/sh"] {
            let tree = [(1, 0, "/usr/bin/node"), (2, 1, shell), (3, 2, "/usr/bin/node")];
            assert_eq!(target(&launch("npm"), &tree), Process(3));
        }
    }

    #[test]
    fn npm_on_windows_crosses_the_cmd_hops() {
        let tree = [(1, 0, "cmd.exe"), (2, 1, "node.exe"), (3, 2, "cmd.exe"), (4, 3, "node.exe")];
        assert_eq!(target(&launch("npm.cmd"), &tree), Process(4));
    }

    #[test]
    fn npm_as_a_shell_line() {
        let tree = [(1, 0, "sh"), (2, 1, "node"), (3, 2, "sh"), (4, 3, "app")];
        assert_eq!(target(&launch("npm run dev"), &tree), Process(4));
    }

    #[test]
    fn npm_update_notifier_is_never_measured() {
        let npm = launch("npm");
        let mut state = WalkState::default();
        let tree = [(1, 0, "node"), (2, 1, "node"), (3, 1, "sh"), (4, 3, "app")];
        assert_eq!(tick(&npm, &mut state, &tree[..2]), Pending);
        assert_eq!(tick(&npm, &mut state, &tree), Process(4));
    }

    #[test]
    fn npm_before_the_script_starts_is_pending() {
        assert_eq!(target(&launch("npm"), &[(1, 0, "node"), (2, 1, "sh")]), Pending);
    }

    #[test]
    fn npm_finds_an_exec_replacement_without_observing_the_shell() {
        let npm = launch("npm");
        let mut state = WalkState::default();
        let tree = [(1, 0, "node"), (2, 1, "node")];
        assert_eq!(tick(&npm, &mut state, &tree), Pending);
        assert_eq!(tick(&npm, &mut state, &tree), Process(2));
    }

    #[test]
    fn npm_waits_when_the_only_child_changes() {
        let npm = launch("npm");
        let mut state = WalkState::default();
        assert_eq!(tick(&npm, &mut state, &[(1, 0, "node"), (2, 1, "node")]), Pending);
        assert_eq!(tick(&npm, &mut state, &[(1, 0, "node"), (3, 1, "node")]), Pending);
    }

    #[test]
    fn npm_needs_two_consecutive_ticks_with_just_one_child() {
        let npm = launch("npm");
        let mut state = WalkState::default();
        let tree = [(1, 0, "node"), (2, 1, "app"), (3, 1, "node")];
        assert_eq!(tick(&npm, &mut state, &tree[..2]), Pending);
        assert_eq!(tick(&npm, &mut state, &tree), Pending);
        assert_eq!(tick(&npm, &mut state, &tree), Pending);
        assert_eq!(tick(&npm, &mut state, &tree[..2]), Pending);
        assert_eq!(tick(&npm, &mut state, &tree[..2]), Process(2));
    }

    #[test]
    fn yarn_finds_a_direct_child_on_the_second_tick() {
        let yarn = launch("yarn");
        let mut state = WalkState::default();
        let tree = [(1, 0, "yarn"), (2, 1, "/work/app")];
        assert_eq!(tick(&yarn, &mut state, &tree), Pending);
        assert_eq!(tick(&yarn, &mut state, &tree), Process(2));
    }

    #[test]
    fn a_pipeline_script_is_pending() {
        let tree = [(1, 0, "node"), (2, 1, "sh"), (3, 2, "app"), (4, 2, "tee")];
        assert_eq!(target(&launch("npm"), &tree), Pending);
    }

    #[test]
    fn the_next_command_of_a_script_is_found_after_the_first_exits() {
        let npm = launch("npm");
        for pid in [3, 4] {
            assert_eq!(target(&npm, &[(1, 0, "node"), (2, 1, "sh"), (pid, 2, "app")]), Process(pid));
        }
    }

    #[test]
    fn go_run_finds_the_built_program_with_the_system_environment_off() {
        let mut cfg = config("go");
        cfg.extras.include_system_env = false;
        let go = RunLaunch::for_config(&cfg, Path::new("/work"));
        assert_eq!(target(&go, &[(1, 0, "go"), (2, 1, "/tmp/go-build123/b001/exe/app")]), Process(2));
    }

    #[test]
    fn go_run_recognizes_the_build_folder_without_reading_the_environment() {
        let cfg = config("go");
        let cwd = Path::new("/work");
        let go = pick_launch(&crate::process::invocation(&cfg, cwd), &cfg, cwd, cwd, &|key| panic!("read {key}"));
        for app in [
            "/scratch/go-build123/b001/exe/app",
            "/private/tmp/go-build123/b002/exe/main",
            r"C:\Users\u\AppData\Local\Temp\go-build9\b001\exe\app.exe",
        ] {
            assert_eq!(target(&go, &[(1, 0, "go"), (2, 1, app)]), Process(2), "{app}");
        }
    }

    #[test]
    fn go_run_needs_exactly_one_matching_process_in_its_tree() {
        let go = launch("go");
        let app = "/tmp/go-build123/b001/exe/app";
        let rows = [(1, 0, "go"), (2, 0, app), (3, 1, "wrapper"), (4, 3, app), (5, 1, "/other/go-build9/b2/exe/other")];
        assert_eq!(target(&go, &rows[..3]), Pending);
        assert_eq!(target(&go, &rows[..4]), Process(4));
        assert_eq!(target(&go, &rows), Pending);
    }

    #[cfg(unix)]
    #[test]
    fn go_accepts_both_spellings_of_a_linked_temp_folder() {
        let dir = tempfile::tempdir().unwrap();
        let tmp = dir.path().join("tmp");
        std::os::unix::fs::symlink(dir.path(), &tmp).unwrap();
        let mut cfg = config("go");
        cfg.env.insert("GOTMPDIR".into(), tmp.to_string_lossy().into_owned());
        let go = pick(&cfg, false, "/work", "/work");
        for folder in [tmp, dir.path().canonicalize().unwrap()] {
            let exe = folder.join("go-build123/b001/exe/main");
            assert_eq!(target(&go, &[(1, 0, "go"), (2, 1, exe.to_str().unwrap())]), Process(2));
        }
    }

    #[test]
    fn go_run_while_compiling_is_pending() {
        assert_eq!(target(&launch("go"), &[(1, 0, "go"), (2, 1, "compile"), (3, 1, "link")]), Pending);
    }

    #[test]
    fn go_run_never_measures_other_children() {
        let go = launch("go");
        for child in [
            "/usr/bin/git",
            "/tmp/go-build123/bad/exe/app",
            "/tmp/go-build/b001/exe/app",
            "/tmp/go-build1/exe/app",
            "/tmp/go-build1/b/exe/app",
            "/tmp/go-build1/b001/exe/app/other",
            "/usr/local/bin/app",
        ] {
            assert_eq!(target(&go, &[(1, 0, "go"), (2, 1, child)]), Pending, "{child}");
        }
    }

    #[test]
    fn dotnet_run_targets_the_apphost() {
        for (cwd, exe) in [
            ("/work", "/work/bin/Debug/net11.0/probe-dotnet"),
            ("/Users/u/work", "/Users/u/work/bin/Release/net9.0/app"),
            (r"C:\work", r"C:\work\bin\Debug\net9.0\app.exe"),
            ("/work", "/work/bin/Debug/net9.0/linux-x64/App"),
            (r"C:\work", r"C:\work\bin\Debug\net9.0\win-x64\App.exe"),
        ] {
            let dotnet = pick(&config("dotnet.exe"), false, cwd, cwd);
            let rows = [(1, 0, "dotnet"), (2, 1, "MSBuild"), (3, 2, "VBCSCompiler"), (4, 1, exe)];
            assert_eq!(target(&dotnet, &rows[..3]), Pending);
            assert_eq!(target(&dotnet, &rows), Process(4));
        }
    }

    #[test]
    fn dotnet_app_without_an_apphost_is_pending() {
        assert_eq!(target(&launch("dotnet"), &[(1, 0, "dotnet"), (2, 1, "dotnet")]), Pending);
    }

    #[test]
    fn dotnet_project_dir_from_the_project_argument() {
        for project in ["src/App", "src/App/App.csproj"] {
            let mut cfg = config("dotnet");
            cfg.args = vec!["run".into(), "--project".into(), project.into()];
            let dotnet = pick(&cfg, false, "/work", "/work");
            assert_eq!(target(&dotnet, &[(1, 0, "dotnet"), (2, 1, "/work/src/App/bin/Debug/net9.0/App")]), Process(2));
        }
    }

    #[test]
    fn gradle_is_unsupported() {
        for cmd in ["gradle", "gradlew", "gradlew.bat"] {
            assert_eq!(target(&launch(cmd), &[(1, 0, "java"), (2, 1, "java")]), Unsupported);
        }
    }

    #[test]
    fn maven_targets_the_forked_jvm() {
        for cmd in ["mvn", "mvnw"] {
            assert_eq!(target(&launch(cmd), &[(1, 0, "/jdk/bin/java"), (2, 1, "/jdk/bin/java")]), Process(2));
        }
        let mvn = launch("mvnw.cmd");
        let tree = [(1, 0, "cmd.exe"), (2, 1, "java.exe"), (3, 2, "java.exe")];
        assert_eq!(target(&mvn, &tree[..2]), Pending);
        assert_eq!(target(&mvn, &tree), Process(3));
        assert_eq!(target(&mvn, &[(1, 0, "java"), (2, 1, "java"), (3, 1, "java")]), Pending);
    }

    #[test]
    fn maven_exec_java_in_process_is_pending() {
        assert_eq!(target(&launch("mvn"), &[(1, 0, "java"), (2, 1, "git")]), Pending);
    }
}
