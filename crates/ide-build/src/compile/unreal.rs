//! Unreal Engine projects, built by the engine's own scripts through UnrealBuildTool.
//!
//! In an engine built from source, a project's editor target shares its build with the engine: a
//! build may recompile engine modules, and a clean deletes the editor itself. Those builds first
//! find out what they would change and stop there, until the user allows it
//! ([`BuildPlan::allow_engine_changes`]).

use crate::process;

use super::{BuildKind, BuildPlan, BuildStep, BuildSystem, Format};
use ide_core::settings::UnrealSettings;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_workspace::unreal::{self, engine, targets};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};

const TARGET_FILE: &str = ".Target.cs";
const NO_ENGINE_CHANGES: &str = "-NoEngineChanges";
/// UnrealBuildTool's line before the files that [`NO_ENGINE_CHANGES`] protects.
const WOULD_MODIFY: &str = "would modify the following existing engine files";
/// How many paths [`EngineChanges::files`] holds.
const LISTED_FILES: usize = 8;

/// What a build or clean would do to the engine the project builds against. Nothing was done yet.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EngineChanges {
    /// The engine's files would be deleted, not only rebuilt.
    pub deletes: bool,
    /// Files and folders of the engine; `files` holds the first ones.
    pub count: u32,
    pub files: Vec<String>,
    /// The Unreal Editor itself is one of them.
    pub editor: bool,
    /// The engine was never built for this target, configuration and platform, so the build
    /// compiles a large part of it. No file is listed.
    pub first_build: bool,
}

impl EngineChanges {
    pub(super) fn first() -> Self {
        EngineChanges { first_build: true, ..Default::default() }
    }

    pub(super) fn message(&self) -> String {
        if self.first_build {
            return "Stopped before building a large part of the Unreal Engine, which was not built for this target, \
                    configuration and platform yet"
                .to_owned();
        }
        let verb = if self.deletes { "deleting" } else { "changing" };
        format!("Stopped before {verb} files of the Unreal Engine ({})", self.count)
    }
}

/// The targets of an Unreal Engine project, and what is built.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnrealTargets {
    pub targets: Vec<UnrealTarget>,
    /// The chosen target, platform and configuration, or what replaces a choice that can't be built.
    pub target: String,
    pub platform: String,
    pub configuration: targets::Configuration,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnrealTarget {
    pub name: String,
    pub kind: targets::TargetKind,
    /// What the engine can build it for.
    pub platforms: Vec<targets::BuildPlatform>,
}

/// The targets of the project in `dir`; `None` without C++ code or an engine. With `cache`,
/// UnrealBuildTool is asked for them and for the platforms whose build tools are there, which runs
/// the project's C# files. Without it, only the files are read.
pub fn unreal_targets(
    dir: &Path,
    settings: &UnrealSettings,
    cache: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<Option<UnrealTargets>> {
    let Some(engine) = unreal::detect(dir).and_then(|info| info.engine) else { return Ok(None) };
    let engine = PathBuf::from(engine.root);
    let Some(chosen) = targets::chosen(dir, &engine, settings) else { return Ok(None) };
    let mut listed = targets::declared(dir);
    let mut platforms = vec![targets::HOST_PLATFORM.to_owned()];
    if let Some(cache) = cache {
        let (asked, valid) = rayon::join(
            || ask_targets(dir, &engine, cache, cancel),
            || ask(dir, &engine, &["-Mode=ValidatePlatforms", "-AllPlatforms"], cancel),
        );
        listed = asked?;
        platforms = targets::valid_platforms(&valid?);
    }
    if !platforms.contains(&chosen.platform) {
        platforms.push(chosen.platform.clone());
    }
    let info = |t: targets::Target| UnrealTarget {
        platforms: targets::buildable(&engine, t.kind, &platforms),
        name: t.name,
        kind: t.kind,
    };
    Ok(Some(UnrealTargets {
        targets: listed.into_iter().map(info).filter(|t| !t.platforms.is_empty()).collect(),
        target: chosen.target.name,
        platform: chosen.platform,
        configuration: chosen.configuration,
    }))
}

fn ask_targets(dir: &Path, engine: &Path, cache: &Path, cancel: &CancellationToken) -> IdeResult<Vec<targets::Target>> {
    let project = unreal::project_file(dir).ok_or_else(|| IdeError::not_found("no Unreal Engine project found"))?;
    std::fs::create_dir_all(cache)?;
    let output = cache.join("unreal-targets.json");
    let (project, written) = (format!("-Project={}", project.display()), format!("-Output={}", output.display()));
    // Without -IncludeAllTargets, targets that aren't a default one of the project are left out.
    let args = ["-Mode=QueryTargets", &project, &written, "-IncludeAllTargets", "-DontIncludeProgramTargets"];
    ask(dir, engine, &args, cancel)?;
    targets::queried(dir, cache, &std::fs::read_to_string(&output)?)
        .ok_or_else(|| IdeError::internal("UnrealBuildTool listed no targets"))
}

/// Runs UnrealBuildTool and returns its output.
fn ask(dir: &Path, engine: &Path, args: &[&str], cancel: &CancellationToken) -> IdeResult<String> {
    let script = engine.join("Engine").join("Build").join("BatchFiles").join("Build.bat");
    let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
    let mut text = String::new();
    let out = process::run_bounded(&script.to_string_lossy(), &args, dir, &Default::default(), cancel, |_, line| {
        text.push_str(line);
        text.push('\n');
    })?;
    if out.success {
        return Ok(text);
    }
    let last = text.lines().rfind(|l| !l.trim().is_empty()).unwrap_or("UnrealBuildTool failed");
    Err(IdeError::internal(last.trim()))
}

/// Reads from a step's output what it would change in the engine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct EngineGuard {
    /// The engine's root, as [`comparable`].
    engine: String,
    deletes: bool,
}

pub(super) struct GuardedOutput<'a> {
    guard: &'a EngineGuard,
    listing: bool,
    changes: EngineChanges,
}

fn comparable(path: &str) -> String {
    path.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

impl EngineGuard {
    fn new(engine: &Path, deletes: bool) -> Self {
        EngineGuard { engine: comparable(&engine.to_string_lossy()) + "\\", deletes }
    }

    pub(super) fn read(&self) -> GuardedOutput<'_> {
        let changes = EngineChanges { deletes: self.deletes, ..Default::default() };
        GuardedOutput { guard: self, listing: false, changes }
    }
}

impl GuardedOutput<'_> {
    pub(super) fn feed(&mut self, line: &str) {
        let line = line.trim();
        let path = if self.guard.deletes {
            line.strip_prefix("Deleting ").and_then(|rest| rest.strip_suffix("..."))
        } else {
            self.listing |= line.contains(WOULD_MODIFY);
            self.listing.then_some(line)
        };
        let Some(path) = path else { return };
        let key = comparable(path);
        if !key.starts_with(&self.guard.engine) {
            return;
        }
        self.changes.count += 1;
        self.changes.editor |= key.ends_with("\\unrealeditor.exe");
        if self.changes.files.len() < LISTED_FILES {
            self.changes.files.push(path.to_owned());
        }
    }

    pub(super) fn finish(self) -> Option<EngineChanges> {
        (self.changes.count > 0).then_some(self.changes)
    }
}

/// `[12/345] Compile [x64] Probe.cpp`.
pub(super) fn progress_of(line: &str) -> Option<(String, Option<f32>)> {
    let (count, action) = line.trim().strip_prefix('[')?.split_once(']')?;
    let (done, total) = count.split_once('/')?;
    let (done, total): (u32, u32) = (done.parse().ok()?, total.parse().ok()?);
    Some((action.trim().to_owned(), Some((done as f32 / total.max(1) as f32).min(1.0))))
}

struct Scripts {
    dir: PathBuf,
    project: PathBuf,
    build: targets::Choice,
    engine: PathBuf,
    /// The engine was built from source, so the project's build can reach it.
    shared: bool,
}

/// How to build the project in `dir`; `None` when it has no C++ code. The chosen target is built,
/// unless `file` is what a launch on this computer needs: a `<name>.Target.cs`, or the `.uproject`
/// for the editor.
fn scripts(dir: &Path, file: Option<&Path>, settings: &UnrealSettings) -> IdeResult<Option<Scripts>> {
    let project = unreal::project_file(dir).ok_or_else(|| IdeError::not_found("no Unreal Engine project found"))?;
    if unreal::targets(dir).is_empty() {
        return Ok(None);
    }
    let name = project.file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    let engine = unreal::detect(dir)
        .and_then(|info| info.engine)
        .ok_or_else(|| IdeError::unavailable(format!("The Unreal Engine that {name} uses was not found")))?;
    let engine = PathBuf::from(engine.root);
    let launched = match file {
        Some(file) if unreal::is_project_file(file) => unreal::editor_target(dir),
        Some(file) => file.file_name().and_then(|n| Some(n.to_str()?.strip_suffix(TARGET_FILE)?.to_owned())),
        None => None,
    };
    let launched = launched.and_then(|name| targets::declared(dir).into_iter().find(|t| t.name == name));
    let build = match launched {
        Some(target) => Some(targets::startable(&engine, target, settings)),
        None => targets::chosen(dir, &engine, settings),
    };
    let build = build.ok_or_else(|| IdeError::invalid(format!("{name} has no editor target in its Source folder")))?;
    let shared = !engine::is_installed_build(&engine);
    Ok(Some(Scripts { dir: dir.to_path_buf(), project, build, engine, shared }))
}

impl Scripts {
    fn step(&self, script: &str, options: &[&str]) -> BuildStep {
        let program = self.engine.join("Engine").join("Build").join("BatchFiles").join(script);
        let project = format!("-Project={}", self.project.display());
        let targets::Choice { target, platform, configuration } = &self.build;
        let mut args = vec![target.name.as_str(), platform, configuration.name(), &project, "-WaitMutex"];
        args.extend(options);
        BuildStep::new(program.to_string_lossy(), &args, &self.dir, Format::Unreal)
    }

    fn build(&self, script: &str) -> BuildStep {
        if !self.shared {
            return self.step(script, &[]);
        }
        let mut step = self.step(script, &[NO_ENGINE_CHANGES]);
        step.engine_guard = Some(EngineGuard::new(&self.engine, false));
        step.first_engine_build = targets::is_first_engine_build(&self.dir, &self.engine, &self.build);
        step
    }

    /// Lists what a clean deletes, without deleting it.
    fn clean_check(&self) -> Option<BuildStep> {
        self.shared.then(|| {
            let mut step = self.step("Clean.bat", &["-DryRun"]);
            step.engine_guard = Some(EngineGuard::new(&self.engine, true));
            step
        })
    }
}

pub(super) fn steps(
    dir: &Path,
    kind: BuildKind,
    file: Option<&Path>,
    settings: &UnrealSettings,
) -> IdeResult<Vec<BuildStep>> {
    if kind == BuildKind::Artifacts {
        return cook_steps(dir, file, settings);
    }
    let Some(scripts) = scripts(dir, file, settings)? else { return Ok(Vec::new()) };
    Ok(match kind {
        BuildKind::Rebuild => scripts.clean_check().into_iter().chain([scripts.build("Rebuild.bat")]).collect(),
        _ => vec![scripts.build("Build.bat")],
    })
}

/// Cooks the content for the target of a `<name>.Target.cs`, which the built program reads from
/// `Saved/Cooked`. The editor does the cooking, so its target is built first.
fn cook_steps(dir: &Path, file: Option<&Path>, settings: &UnrealSettings) -> IdeResult<Vec<BuildStep>> {
    let target = file.filter(|f| f.to_string_lossy().ends_with(TARGET_FILE));
    let Some(program) = target.map(|f| scripts(dir, Some(f), settings)).transpose()?.flatten() else {
        return Err(IdeError::invalid("Unreal Engine projects are packaged in the Unreal Editor"));
    };
    // The editor's own configuration has nothing to do with the one of the program.
    let editor = scripts(dir, Some(&program.project), &UnrealSettings::default())?;
    let platform = match program.build.target.kind {
        targets::TargetKind::Client => "WindowsClient",
        targets::TargetKind::Server => "WindowsServer",
        _ => "Windows",
    };
    let command = program.engine.join("Engine").join("Binaries").join("Win64").join("UnrealEditor-Cmd.exe");
    let (project, platform) = (program.project.to_string_lossy(), format!("-TargetPlatform={platform}"));
    // Without -SkipZenStore the content goes to a server that stops with the cook, and the
    // program then waits for it.
    let args = [&*project, "-run=Cook", &platform, "-SkipZenStore", "-unattended", "-nop4", "-stdout"];
    let cook = BuildStep::new(command.to_string_lossy(), &args, dir, Format::Unreal);
    Ok(editor.iter().map(|editor| editor.build("Build.bat")).chain([cook]).collect())
}

/// Deletes the build output of the chosen target of the project in `dir`.
pub fn unreal_clean_plan(dir: &Path, settings: &UnrealSettings) -> IdeResult<BuildPlan> {
    let steps = match scripts(dir, None, settings)? {
        Some(scripts) => scripts.clean_check().into_iter().chain([scripts.step("Clean.bat", &[])]).collect(),
        None => Vec::new(),
    };
    let name = dir.file_name().map_or_else(|| "project".to_owned(), |n| n.to_string_lossy().into_owned());
    Ok(BuildPlan { system: BuildSystem::Unreal, title: format!("{name}: clean"), steps })
}

impl BuildPlan {
    /// Builds and cleans also what belongs to the engine, without stopping first.
    pub fn allow_engine_changes(&mut self) {
        self.steps.retain(|step| !step.engine_guard.as_ref().is_some_and(|guard| guard.deletes));
        for step in &mut self.steps {
            step.first_engine_build = false;
            if step.engine_guard.take().is_some() {
                step.args.retain(|arg| arg != NO_ENGINE_CHANGES);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::BuildModel;

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    /// A project inside its engine's folder, with the solutions UnrealBuildTool generates.
    fn project(temp: &Path, installed: bool) -> PathBuf {
        let engine = temp.join("UE");
        std::fs::create_dir_all(engine.join("Engine/Binaries")).unwrap();
        write(&engine.join("Engine/Build/Build.version"), r#"{"MajorVersion":5,"MinorVersion":9}"#);
        if installed {
            write(&engine.join("Engine/Build/InstalledBuild.txt"), "");
        }
        let root = engine.join("Probe");
        write(&root.join("Probe.uproject"), "{}");
        write(&root.join("Probe.sln"), "");
        write(&root.join("Automation_Probe.sln"), "");
        write(&root.join("Source/Probe.Target.cs"), "Type = TargetType.Game;");
        write(&root.join("Source/ProbeEditor.Target.cs"), "Type = TargetType.Editor;");
        root
    }

    fn plan(root: &Path, kind: BuildKind) -> IdeResult<BuildPlan> {
        super::super::plan(root, &BuildModel::default(), kind, None, None, None, &CancellationToken::new())
    }

    fn scripts_of(plan: &BuildPlan) -> Vec<(String, Vec<String>)> {
        let name = |step: &BuildStep| Path::new(&step.program).file_name().unwrap().to_string_lossy().into_owned();
        plan.steps.iter().map(|step| (name(step), step.args[4..].to_vec())).collect()
    }

    fn script(name: &str, options: &[&str]) -> (String, Vec<String>) {
        (name.to_owned(), options.iter().map(|o| (*o).to_owned()).collect())
    }

    #[test]
    fn an_unreal_project_builds_its_editor_target_and_never_its_solutions() {
        let temp = tempfile::tempdir().unwrap();
        let root = project(temp.path(), true);
        let build = plan(&root, BuildKind::Build).unwrap();
        assert_eq!(build.system, BuildSystem::Unreal);
        assert_eq!(scripts_of(&build), [script("Build.bat", &["-WaitMutex"])]);
        let project = format!("-Project={}", root.join("Probe.uproject").display());
        assert_eq!(build.steps[0].args[..4], ["ProbeEditor", "Win64", "Development", project.as_str()]);
        assert_eq!(build.steps[0].engine_guard, None);
        assert_eq!(scripts_of(&plan(&root, BuildKind::Rebuild).unwrap()), [script("Rebuild.bat", &["-WaitMutex"])]);
        assert_eq!(
            scripts_of(&unreal_clean_plan(&root, &UnrealSettings::default()).unwrap()),
            [script("Clean.bat", &["-WaitMutex"])]
        );
        assert!(plan(&root, BuildKind::Artifacts).is_err());
    }

    #[test]
    fn a_launch_builds_what_it_starts_and_everything_else_the_chosen_target() {
        let temp = tempfile::tempdir().unwrap();
        let root = project(temp.path(), false);
        let unreal =
            UnrealSettings { target: "Probe".into(), configuration: "Shipping".into(), platform: "Android".into() };
        let built = |file: Option<&str>| {
            let settings =
                super::super::PlanSettings { cmake: None, auto_discover_maven: true, unreal: unreal.clone() };
            let (file, token) = (file.map(|f| root.join(f)), CancellationToken::new());
            let model = BuildModel::default();
            let plan =
                super::super::plan(&root, &model, BuildKind::Build, file.as_deref(), Some(settings), None, &token);
            plan.unwrap().steps[0].args[..3].join(" ")
        };
        assert_eq!(built(None), "Probe Android Shipping");
        assert_eq!(built(Some("Source/Probe/Probe.cpp")), "Probe Android Shipping");
        assert_eq!(built(Some("Source/Probe.Target.cs")), "Probe Win64 Shipping");
        assert_eq!(built(Some("Probe.uproject")), "ProbeEditor Win64 Development");
        assert_eq!(unreal_clean_plan(&root, &unreal).unwrap().steps[0].args[..3].join(" "), "Probe Android Shipping");
    }

    #[test]
    fn content_is_cooked_for_a_target_by_the_editor_built_first() {
        let temp = tempfile::tempdir().unwrap();
        let root = project(temp.path(), true);
        write(&root.join("Source/ProbeServer.Target.cs"), "Type = TargetType.Server;");
        for (target, platform) in [("Probe", "Windows"), ("ProbeServer", "WindowsServer")] {
            let file = root.join(format!("Source/{target}.Target.cs"));
            let token = CancellationToken::new();
            let model = BuildModel::default();
            let plan = super::super::plan(&root, &model, BuildKind::Artifacts, Some(&file), None, None, &token);
            let steps = plan.unwrap().steps;
            assert_eq!(steps[0].args[..3], ["ProbeEditor", "Win64", "Development"]);
            assert!(steps[1].program.ends_with("UnrealEditor-Cmd.exe"));
            assert_eq!(steps[1].args[1..4], ["-run=Cook", &format!("-TargetPlatform={platform}"), "-SkipZenStore"]);
        }
    }

    #[test]
    fn the_targets_are_listed_with_what_is_chosen() {
        let temp = tempfile::tempdir().unwrap();
        let root = project(temp.path(), false);
        let listed = |settings: &UnrealSettings| {
            unreal_targets(&root, settings, None, &CancellationToken::new()).unwrap().unwrap()
        };
        let android = UnrealSettings { target: "Probe".into(), platform: "Android".into(), ..Default::default() };
        for (settings, target, platforms) in
            [(UnrealSettings::default(), "ProbeEditor", vec!["Win64"]), (android, "Probe", vec!["Win64", "Android"])]
        {
            let found = listed(&settings);
            assert_eq!((found.target.as_str(), found.platform.as_str()), (target, *platforms.last().unwrap()));
            assert_eq!(found.targets[0].platforms.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), platforms);
            assert_eq!(found.targets[1].platforms.len(), 1);
        }
        std::fs::remove_dir_all(root.join("Source")).unwrap();
        assert_eq!(unreal_targets(&root, &UnrealSettings::default(), None, &CancellationToken::new()).unwrap(), None);
    }

    #[test]
    fn a_project_without_an_engine_is_an_error_and_one_without_code_has_nothing_to_do() {
        let temp = tempfile::tempdir().unwrap();
        let root = project(temp.path(), true);
        write(&root.join("Probe.uproject"), r#"{"EngineAssociation":"no-such-engine"}"#);
        assert!(plan(&root, BuildKind::Build).unwrap_err().message.contains("was not found"));
        std::fs::remove_dir_all(root.join("Source")).unwrap();
        let blueprints = plan(&root, BuildKind::Build).unwrap();
        assert_eq!((blueprints.system, blueprints.steps.len()), (BuildSystem::Unreal, 0));
    }

    #[test]
    fn a_source_build_is_checked_first_until_its_changes_are_allowed() {
        let temp = tempfile::tempdir().unwrap();
        let root = project(temp.path(), false);
        let check = script("Clean.bat", &["-WaitMutex", "-DryRun"]);
        let mut build = plan(&root, BuildKind::Build).unwrap();
        assert_eq!(scripts_of(&build), [script("Build.bat", &["-WaitMutex", "-NoEngineChanges"])]);
        let mut rebuild = plan(&root, BuildKind::Rebuild).unwrap();
        let guarded = script("Rebuild.bat", &["-WaitMutex", "-NoEngineChanges"]);
        assert_eq!(scripts_of(&rebuild), [check.clone(), guarded]);
        let mut clean = unreal_clean_plan(&root, &UnrealSettings::default()).unwrap();
        assert_eq!(scripts_of(&clean), [check, script("Clean.bat", &["-WaitMutex"])]);
        for (plan, allowed) in [(&mut build, "Build.bat"), (&mut rebuild, "Rebuild.bat"), (&mut clean, "Clean.bat")] {
            plan.allow_engine_changes();
            assert_eq!(scripts_of(plan), [script(allowed, &["-WaitMutex"])]);
            assert!(plan.steps.iter().all(|s| s.engine_guard.is_none()));
        }
    }

    #[test]
    fn the_first_build_of_the_engine_stops_before_it_starts() {
        let temp = tempfile::tempdir().unwrap();
        let root = project(temp.path(), false);
        let mut build = plan(&root, BuildKind::Build).unwrap();
        let run = |plan: &BuildPlan| crate::compile::run(&root, plan, &CancellationToken::new(), &|_| {}).unwrap();
        let stopped = run(&build);
        assert!(!stopped.success);
        assert_eq!(stopped.engine_changes, Some(EngineChanges::first()));
        build.allow_engine_changes();
        // The engine of this test has no script to run.
        assert_eq!(run(&build).engine_changes, None);
        let output = temp.path().join("UE/Engine/Intermediate/Build/Win64/x64/UnrealEditor/Development");
        std::fs::create_dir_all(output).unwrap();
        assert!(!plan(&root, BuildKind::Build).unwrap().steps[0].first_engine_build);
        write(&temp.path().join("UE/Engine/Build/InstalledBuild.txt"), "");
        std::fs::remove_dir_all(temp.path().join("UE/Engine/Intermediate")).unwrap();
        assert!(!plan(&root, BuildKind::Build).unwrap().steps[0].first_engine_build);
    }

    #[test]
    fn engine_files_are_read_from_a_dry_run_and_a_refused_build() {
        let read = |deletes: bool, output: &str| {
            let guard = EngineGuard::new(Path::new("D:/UE"), deletes);
            let mut read = guard.read();
            output.lines().for_each(|line| read.feed(line));
            read.finish()
        };
        let clean = read(
            true,
            "Cleaning ProbeEditor binaries...\n    \
             Deleting D:\\UE\\Engine\\Binaries\\Win64\\UnrealEditor.exe...\n    \
             Deleting D:\\UE\\Engine\\Intermediate\\Build\\...\n    \
             Deleting C:\\Probe\\Binaries\\Win64\\UnrealEditor-Probe.dll...\n",
        )
        .unwrap();
        assert_eq!((clean.deletes, clean.count, clean.editor), (true, 2, true));
        assert_eq!(clean.files[1], "D:\\UE\\Engine\\Intermediate\\Build\\");
        assert_eq!(read(true, "    Deleting C:\\Probe\\Binaries\\Win64\\UnrealEditor-Probe.dll...\n"), None);

        let build = read(
            false,
            "D:\\UE\\Engine\\Source\\A.cpp\nBuilding would modify the following existing engine files:\r\n\
             D:\\UE\\Engine\\Binaries\\Win64\\UnrealEditor.modules\r\n\nPlease build from an IDE instead.\n",
        )
        .unwrap();
        assert_eq!((build.deletes, build.count, build.editor), (false, 1, false));
    }

    #[test]
    fn actions_are_progress() {
        let (message, fraction) = progress_of("[3/12] Compile [x64] Probe.cpp").unwrap();
        assert_eq!((message.as_str(), fraction), ("Compile [x64] Probe.cpp", Some(0.25)));
        assert_eq!(progress_of("[Adaptive Build] Excluded from unity"), None);
    }
}
