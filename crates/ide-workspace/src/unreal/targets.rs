//! The build targets of an Unreal Engine project, and what its engine can build them for.

use super::engine;
use ide_core::settings::UnrealSettings;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Component, Path, PathBuf};

/// The platform the editor and the programs started here run on.
pub const HOST_PLATFORM: &str = "Win64";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "UnrealTargetKind")]
pub enum TargetKind {
    Game,
    Editor,
    Client,
    Server,
    Program,
}

impl TargetKind {
    /// UnrealBuildTool's name of the type (`TargetType.Editor`).
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "Game" => TargetKind::Game,
            "Editor" => TargetKind::Editor,
            "Client" => TargetKind::Client,
            "Server" => TargetKind::Server,
            "Program" => TargetKind::Program,
            _ => return None,
        })
    }

    fn of_name(target: &str) -> Self {
        [("Editor", TargetKind::Editor), ("Client", TargetKind::Client), ("Server", TargetKind::Server)]
            .into_iter()
            .find(|(suffix, _)| target.ends_with(suffix))
            .map_or(TargetKind::Game, |(_, kind)| kind)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename = "UnrealConfiguration")]
pub enum Configuration {
    Debug,
    DebugGame,
    #[default]
    Development,
    Test,
    Shipping,
}

impl Configuration {
    pub const ALL: [Self; 5] = [Self::Debug, Self::DebugGame, Self::Development, Self::Test, Self::Shipping];

    /// The name UnrealBuildTool takes and writes.
    pub fn name(self) -> &'static str {
        match self {
            Self::Debug => "Debug",
            Self::DebugGame => "DebugGame",
            Self::Development => "Development",
            Self::Test => "Test",
            Self::Shipping => "Shipping",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|c| c.name() == name)
    }

    /// Whether Unreal Editor itself can be built and started in it.
    pub fn has_editor(self) -> bool {
        matches!(self, Self::Debug | Self::DebugGame | Self::Development)
    }
}

/// A target of the project: `Source/<name>.Target.cs`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub name: String,
    pub kind: TargetKind,
}

/// The targets in the project's `Source` folder, with the types read from their text. A target
/// that inherits its type has the one its name ends with, until UnrealBuildTool says otherwise
/// ([`queried`]).
pub fn declared(root: &Path) -> Vec<Target> {
    let kind = |name: &str| {
        let text = std::fs::read_to_string(root.join("Source").join(format!("{name}.Target.cs"))).ok()?;
        text.split("TargetType.").skip(1).find_map(|rest| {
            TargetKind::parse(rest.split(|c: char| !c.is_ascii_alphanumeric()).next().unwrap_or_default())
        })
    };
    let target = |name: String| Target { kind: kind(&name).unwrap_or_else(|| TargetKind::of_name(&name)), name };
    super::targets(root).into_iter().map(target).collect()
}

/// The project's own targets in what UnrealBuildTool's `QueryTargets` mode wrote to a file in
/// `dir`. It lists the engine's targets too, and writes some paths relative to that folder.
pub fn queried(root: &Path, dir: &Path, json: &str) -> Option<Vec<Target>> {
    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct Listed {
        name: String,
        path: String,
        r#type: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct Listing {
        targets: Vec<Listed>,
    }
    let listing: Listing = serde_json::from_str(json.trim_start_matches('\u{feff}')).ok()?;
    let source = comparable(&root.join("Source"));
    let mut targets: Vec<Target> = listing
        .targets
        .into_iter()
        .filter(|t| comparable(&dir.join(t.path.replace('\\', "/"))).starts_with(&source))
        .filter_map(|t| Some(Target { kind: TargetKind::parse(&t.r#type)?, name: t.name }))
        .collect();
    targets.sort_by(|a, b| a.name.cmp(&b.name));
    Some(targets)
}

/// The parts of `path` without `..`, in lower case: paths on Windows differ in case only by accident.
fn comparable(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => drop(out.pop()),
            Component::CurDir => {}
            part => out.push(part.as_os_str().to_string_lossy().to_lowercase()),
        }
    }
    out
}

/// A platform and the configurations a kind of target can be built in for it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "UnrealPlatform")]
pub struct BuildPlatform {
    pub name: String,
    pub configurations: Vec<Configuration>,
}

/// What the engine at `engine` can build targets of `kind` for, out of `platforms`. An engine from
/// Epic's launcher comes with the libraries of a few combinations only, which it lists.
pub fn buildable(engine: &Path, kind: TargetKind, platforms: &[String]) -> Vec<BuildPlatform> {
    let installed = engine::is_installed_build(engine).then(|| installed_configurations(engine));
    let can_build = |platform: &str, configuration: Configuration| {
        if kind == TargetKind::Editor && !(configuration.has_editor() && platform == HOST_PLATFORM) {
            return false;
        }
        installed.as_ref().is_none_or(|installed| {
            installed.iter().any(|i| i.platform == platform && i.configuration == configuration && i.kind == kind)
        })
    };
    platforms
        .iter()
        .map(|platform| BuildPlatform {
            name: platform.clone(),
            configurations: Configuration::ALL.into_iter().filter(|c| can_build(platform, *c)).collect(),
        })
        .filter(|platform| !platform.configurations.is_empty())
        .collect()
}

/// What a build of the project makes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Choice {
    pub target: Target,
    pub platform: String,
    pub configuration: Configuration,
}

/// The target, platform and configuration chosen in `settings`; what isn't there or can't be built
/// falls back to the editor target, this computer's platform and Development.
pub fn chosen(root: &Path, engine: &Path, settings: &UnrealSettings) -> Option<Choice> {
    let declared = declared(root);
    let named = |name: &str| declared.iter().find(|t| t.name == name).cloned();
    let target = named(&settings.target).or_else(|| named(&super::editor_target(root)?))?;
    Some(choice(engine, target, &settings.platform, settings))
}

/// The chosen configuration of `target`, to start it on this computer.
pub fn startable(engine: &Path, target: Target, settings: &UnrealSettings) -> Choice {
    choice(engine, target, HOST_PLATFORM, settings)
}

fn choice(engine: &Path, target: Target, platform: &str, settings: &UnrealSettings) -> Choice {
    let configurations = |platform: &str| {
        buildable(engine, target.kind, &[platform.to_owned()]).pop().map(|p| p.configurations).unwrap_or_default()
    };
    let (platform, configurations) = match configurations(platform) {
        found if !platform.is_empty() && !found.is_empty() => (platform, found),
        _ => (HOST_PLATFORM, configurations(HOST_PLATFORM)),
    };
    let configuration = Configuration::parse(&settings.configuration).filter(|c| configurations.contains(c));
    Choice { platform: platform.to_owned(), configuration: configuration.unwrap_or_default(), target }
}

struct Installed {
    platform: String,
    configuration: Configuration,
    kind: TargetKind,
}

/// The `InstalledPlatformConfigurations` of the engine whose files are there: the platforms other
/// than Windows are optional downloads.
fn installed_configurations(engine: &Path) -> Vec<Installed> {
    let Ok(text) = std::fs::read(engine.join("Engine/Config/BaseEngine.ini")) else { return Vec::new() };
    let host_architecture = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    String::from_utf8_lossy(&text)
        .lines()
        .filter_map(|line| {
            let entry = line.trim().strip_prefix("+InstalledPlatformConfigurations=(")?.strip_suffix(')')?;
            let value = |key: &str| {
                let found = entry.split(',').filter_map(|part| part.trim().split_once('=')).find(|(k, _)| *k == key)?;
                Some(found.1.trim_matches('"'))
            };
            let platform = value("PlatformName")?;
            if platform == HOST_PLATFORM && value("Architecture").is_some_and(|a| a != host_architecture) {
                return None;
            }
            if value("RequiredFile").is_some_and(|file| !engine.join(file.replace('\\', "/")).is_file()) {
                return None;
            }
            Some(Installed {
                platform: platform.to_owned(),
                configuration: Configuration::parse(value("Configuration")?)?,
                kind: TargetKind::parse(value("PlatformType")?)?,
            })
        })
        .collect()
}

/// The platforms whose build tools are there, in the output of UnrealBuildTool's
/// `ValidatePlatforms` mode: `##PlatformValidate: Win64 VALID`.
pub fn valid_platforms(output: &str) -> Vec<String> {
    output
        .lines()
        .filter_map(|line| line.trim().strip_prefix("##PlatformValidate:")?.trim().strip_suffix(" VALID"))
        .map(|name| name.trim().to_owned())
        .collect()
}

/// The program a built target starts, from the receipt its build wrote; `None` when it isn't built.
pub fn built_program(
    root: &Path,
    engine: &Path,
    target: &str,
    platform: &str,
    configuration: Configuration,
) -> Option<PathBuf> {
    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct Receipt {
        launch: Option<String>,
    }
    let text = std::fs::read_to_string(receipt(root, target, platform, configuration)).ok()?;
    let launch = serde_json::from_str::<Receipt>(text.trim_start_matches('\u{feff}')).ok()?.launch?;
    let path = if let Some(rest) = launch.strip_prefix("$(ProjectDir)/") {
        join(root, rest)
    } else if let Some(rest) = launch.strip_prefix("$(EngineDir)/") {
        join(&engine.join("Engine"), rest)
    } else {
        PathBuf::from(launch)
    };
    Some(path)
}

/// The program that starts `choice`: what its build made, or will make.
pub fn program(root: &Path, engine: &Path, choice: &Choice) -> PathBuf {
    let Choice { target, platform, configuration } = choice;
    built_program(root, engine, &target.name, platform, *configuration).unwrap_or_else(|| {
        let (dir, name) = match target.kind {
            TargetKind::Editor => (engine.join("Engine"), "UnrealEditor"),
            _ => (root.to_path_buf(), target.name.as_str()),
        };
        let name = format!("{}.exe", output_name(name, platform, *configuration));
        dir.join("Binaries").join(platform).join(name)
    })
}

/// Whether the engine at `engine`, built from source, was never built for `choice`: building the
/// project then compiles the engine too. DebugGame uses the engine's Development build.
pub fn is_first_engine_build(root: &Path, engine: &Path, choice: &Choice) -> bool {
    let Choice { target, platform, configuration } = choice;
    let app = match target.kind {
        TargetKind::Game => "UnrealGame",
        TargetKind::Editor => "UnrealEditor",
        TargetKind::Client => "UnrealClient",
        TargetKind::Server => "UnrealServer",
        // Programs share nothing with the engine's own targets.
        TargetKind::Program => return false,
    };
    // A target with settings of its own keeps the engine's output in the project.
    if receipt(root, &target.name, platform, *configuration).is_file() {
        return false;
    }
    let configuration = match configuration {
        Configuration::DebugGame => Configuration::Development,
        other => *other,
    };
    let built = |arch: std::fs::DirEntry| arch.path().join(app).join(configuration.name()).is_dir();
    let output = engine.join("Engine/Intermediate/Build").join(platform);
    !std::fs::read_dir(output).is_ok_and(|entries| entries.flatten().any(built))
}

/// `dir` and a path with `/`, in the separators of this platform.
fn join(dir: &Path, path: &str) -> PathBuf {
    path.split('/').fold(dir.to_path_buf(), |dir, part| dir.join(part))
}

fn receipt(root: &Path, target: &str, platform: &str, configuration: Configuration) -> PathBuf {
    let dir = root.join("Binaries").join(platform);
    dir.join(format!("{}.target", output_name(target, platform, configuration)))
}

/// The name of what a target builds: `Probe`, or `Probe-Win64-Shipping` outside Development.
pub fn output_name(target: &str, platform: &str, configuration: Configuration) -> String {
    match configuration {
        Configuration::Development => target.to_owned(),
        _ => format!("{target}-{platform}-{}", configuration.name()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn target(name: &str, kind: TargetKind) -> Target {
        Target { name: name.to_owned(), kind }
    }

    #[test]
    fn declared_targets_have_the_type_their_text_names() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for (name, text) in [
            ("Probe", "Type = TargetType.Game;"),
            ("ProbeClient", "Type = TargetType.Client;"),
            ("ProbeEditor", "Type = TargetType.Editor;"),
            ("ProbeServer", "Type=TargetType.Server ;"),
            ("ProbeSteam", "class ProbeSteamTarget : ProbeTarget"),
            ("ProbeSteamEditor", "class ProbeSteamEditorTarget : ProbeEditorTarget"),
        ] {
            write(&root.join(format!("Source/{name}.Target.cs")), text);
        }
        let expected = [
            target("Probe", TargetKind::Game),
            target("ProbeClient", TargetKind::Client),
            target("ProbeEditor", TargetKind::Editor),
            target("ProbeServer", TargetKind::Server),
            target("ProbeSteam", TargetKind::Game),
            target("ProbeSteamEditor", TargetKind::Editor),
        ];
        assert_eq!(declared(root), expected);
    }

    #[test]
    fn queried_targets_are_only_those_of_the_project() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("Games/Probe");
        let engine = temp.path().join("UE/Engine/Source/UnrealGame.Target.cs");
        let json = serde_json::json!({ "Targets": [
            { "Name": "ProbeEditor", "Path": "..\\Games\\PROBE\\Source\\ProbeEditor.Target.cs", "Type": "Editor" },
            { "Name": "Probe", "Path": root.join("Source/Probe.Target.cs"), "Type": "Game" },
            { "Name": "UnrealGame", "Path": engine, "Type": "Game" },
            { "Name": "Other", "Path": "..\\Games\\ProbeTwo\\Source\\Other.Target.cs", "Type": "Game" },
        ]});
        let found = queried(&root, &temp.path().join("cache"), &json.to_string()).unwrap();
        assert_eq!(found, [target("Probe", TargetKind::Game), target("ProbeEditor", TargetKind::Editor)]);
        assert_eq!(queried(&root, temp.path(), "Unhandled exception"), None);
    }

    #[test]
    fn a_source_build_builds_everything_but_the_editor_for_any_platform() {
        let temp = tempfile::tempdir().unwrap();
        let platforms = ["Win64".to_owned(), "Android".to_owned()];
        let server = buildable(temp.path(), TargetKind::Server, &platforms);
        assert_eq!(server.len(), 2);
        assert!(server.iter().all(|p| p.configurations == Configuration::ALL));
        let editor = buildable(temp.path(), TargetKind::Editor, &platforms);
        assert_eq!(editor.len(), 1);
        use Configuration::{Debug, DebugGame, Development};
        assert_eq!(
            (editor[0].name.as_str(), &editor[0].configurations[..]),
            ("Win64", &[Debug, DebugGame, Development][..])
        );
    }

    #[test]
    fn a_launcher_engine_builds_only_what_it_came_with() {
        let temp = tempfile::tempdir().unwrap();
        let engine = temp.path();
        write(&engine.join("Engine/Build/InstalledBuild.txt"), "");
        write(&engine.join("Engine/Binaries/Win64/UnrealGame.target"), "{}");
        let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
        let entry = |platform: &str, configuration: &str, kind: &str, arch: &str, file: &str| {
            format!(
                "+InstalledPlatformConfigurations=(PlatformName=\"{platform}\", Configuration=\"{configuration}\", \
                 PlatformType=\"{kind}\", Architecture=\"{arch}\"{file}, bCanBeDisplayed=False)\r\n"
            )
        };
        let game = ", RequiredFile=\"Engine\\Binaries\\Win64\\UnrealGame.target\", ProjectType=\"Any\"";
        let android = ", RequiredFile=\"Engine\\Binaries\\Android\\UnrealGame.target\"";
        let ini = [
            "[InstalledPlatforms]\r\nHasInstalledPlatformInfo=true\r\n".to_owned(),
            entry("Win64", "Development", "Editor", arch, ""),
            entry("Win64", "DebugGame", "Editor", "other", ""),
            entry("Win64", "Development", "Game", arch, game),
            entry("Android", "Development", "Game", "arm64", android),
        ];
        write(&engine.join("Engine/Config/BaseEngine.ini"), &ini.concat());
        let platforms = ["Win64".to_owned(), "Android".to_owned()];
        let only = [BuildPlatform { name: "Win64".to_owned(), configurations: vec![Configuration::Development] }];
        assert_eq!(buildable(engine, TargetKind::Editor, &platforms), only);
        assert_eq!(buildable(engine, TargetKind::Game, &platforms), only);
        assert!(buildable(engine, TargetKind::Server, &platforms).is_empty());
        write(&engine.join("Engine/Binaries/Android/UnrealGame.target"), "{}");
        assert_eq!(buildable(engine, TargetKind::Game, &platforms).len(), 2);
    }

    #[test]
    fn a_choice_that_cannot_be_built_falls_back() {
        let temp = tempfile::tempdir().unwrap();
        let (root, engine) = (temp.path().join("Probe"), temp.path().join("UE"));
        write(&root.join("Probe.uproject"), "{}");
        let settings = |target: &str, configuration: &str, platform: &str| UnrealSettings {
            target: target.into(),
            configuration: configuration.into(),
            platform: platform.into(),
        };
        let chosen = |s: UnrealSettings| {
            chosen(&root, &engine, &s).map(|c| format!("{} {} {}", c.target.name, c.platform, c.configuration.name()))
        };
        assert_eq!(chosen(settings("", "", "")), None);
        write(&root.join("Source/Probe.Target.cs"), "Type = TargetType.Game;");
        write(&root.join("Source/ProbeEditor.Target.cs"), "Type = TargetType.Editor;");
        for (given, expected) in [
            (settings("", "", ""), "ProbeEditor Win64 Development"),
            (settings("Gone", "DebugGame", "Win64"), "ProbeEditor Win64 DebugGame"),
            (settings("ProbeEditor", "Shipping", "Android"), "ProbeEditor Win64 Development"),
            (settings("Probe", "Shipping", "Android"), "Probe Android Shipping"),
            (settings("Probe", "Fast", ""), "Probe Win64 Development"),
        ] {
            assert_eq!(chosen(given).as_deref(), Some(expected));
        }
        let game = target("Probe", TargetKind::Game);
        let started = startable(&engine, game, &settings("ProbeEditor", "Shipping", "Android"));
        assert_eq!((started.platform.as_str(), started.configuration), ("Win64", Configuration::Shipping));
    }

    #[test]
    fn platforms_without_their_build_tools_are_left_out() {
        let output = "Log started\r\n##PlatformValidate: Win64 VALID \r\n##PlatformValidate: Mac INVALID \r\n\
                      ##PlatformValidate: Android VALID \r\n";
        assert_eq!(valid_platforms(output), ["Win64", "Android"]);
    }

    #[test]
    fn an_engine_without_output_for_the_choice_is_built_first() {
        let temp = tempfile::tempdir().unwrap();
        let (root, engine) = (temp.path().join("Probe"), temp.path().join("UE"));
        let first = |kind, configuration| {
            let choice = Choice { target: target("Probe", kind), platform: "Win64".into(), configuration };
            is_first_engine_build(&root, &engine, &choice)
        };
        use Configuration::{Debug, DebugGame, Development, Shipping};
        assert!(first(TargetKind::Editor, Development));
        std::fs::create_dir_all(engine.join("Engine/Intermediate/Build/Win64/x64/UnrealEditor/Development")).unwrap();
        assert!(!first(TargetKind::Editor, Development) && !first(TargetKind::Editor, DebugGame));
        assert!(first(TargetKind::Editor, Debug) && first(TargetKind::Game, Development));
        write(&root.join("Binaries/Win64/Probe-Win64-Shipping.target"), "{}");
        assert!(!first(TargetKind::Game, Shipping));
    }

    #[test]
    fn a_receipt_names_the_program_of_a_built_target() {
        let temp = tempfile::tempdir().unwrap();
        let (root, engine) = (temp.path().join("Probe"), temp.path().join("UE"));
        let program = |target: &str, configuration| built_program(&root, &engine, target, "Win64", configuration);
        assert_eq!(program("Probe", Configuration::Development), None);
        write(
            &root.join("Binaries/Win64/Probe.target"),
            "\u{feff}{\"TargetName\":\"Probe\",\"Launch\":\"$(ProjectDir)/Binaries/Win64/Probe.exe\"}",
        );
        write(
            &root.join("Binaries/Win64/ProbeEditor-Win64-DebugGame.target"),
            r#"{"Launch":"$(EngineDir)/Binaries/Win64/UnrealEditor-Win64-DebugGame.exe"}"#,
        );
        assert_eq!(program("Probe", Configuration::Development), Some(root.join("Binaries/Win64/Probe.exe")));
        assert_eq!(program("Probe", Configuration::Shipping), None);
        assert_eq!(
            program("ProbeEditor", Configuration::DebugGame),
            Some(engine.join("Engine/Binaries/Win64/UnrealEditor-Win64-DebugGame.exe"))
        );
    }
}
