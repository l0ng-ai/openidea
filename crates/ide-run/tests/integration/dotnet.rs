use ide_run::{
    detect,
    dotnet::{parse_profiles, parse_project, resolve, solution_projects},
};
use std::fs;
use std::path::PathBuf;

const CONSOLE: &str = r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFrameworks>net10.0; net9.0</TargetFrameworks></PropertyGroup></Project>"#;
const PROFILES: &str = r#"{
  // Project profiles use `dotnet run`; Executable profiles launch their configured host directly.
  "profiles": {
    "http": {"commandName":"Project", "applicationUrl":"http://localhost:5165", "commandLineArgs":"--message \"hello world\"", "workingDirectory":"work", "environmentVariables":{"DEMO":"profile"}},
    "https": {"commandName":"Project", "environmentVariables":{"DEMO":"https"}},
    "IIS Express": {"commandName":"IISExpress"},
    "external": {"commandName":"Executable"},
    "broken": {"commandName":"Project", "environmentVariables":7}
  }
}"#;

fn write(root: &std::path::Path, file: &str, src: &str) {
    let path = root.join(file);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, src).unwrap();
}

#[test]
fn project_properties_and_sdk_defaults() {
    let p = parse_project(CONSOLE).unwrap();
    assert!(p.executable && !p.test);
    assert_eq!(p.frameworks, ["net10.0", "net9.0"]);
    for (sdk, output, executable) in [
        ("Microsoft.NET.Sdk", "", false),
        ("Microsoft.NET.Sdk", "<OutputType>WinExe</OutputType>", true),
        ("Microsoft.NET.Sdk.Web", "", true),
        ("Microsoft.NET.Sdk.Web", "<OutputType>Library</OutputType>", false),
    ] {
        let xml = format!(
            r#"<Project Sdk="{sdk}"><PropertyGroup>{output}<TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>"#
        );
        let p = parse_project(&xml).unwrap();
        assert_eq!(p.executable, executable, "{xml}");
        assert_eq!(p.frameworks, ["net10.0"]);
    }
    let p = parse_project(r#"<Project xmlns="http://schemas.microsoft.com/developer/msbuild/2003"><Sdk Name="Microsoft.NET.Sdk.Web"/><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><PropertyGroup Condition="'$(Configuration)'=='Release'"><OutputType>Library</OutputType></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="18.0" /></ItemGroup></Project>"#).unwrap();
    assert!(p.executable && p.test);
    assert!(parse_project("<Project><PropertyGroup>").is_none());
    assert!(parse_project("garbage").is_none());
    assert!(
        parse_project(
            r#"<Project><ItemGroup><PackageReference Update="microsoft.net.test.sdk" /></ItemGroup></Project>"#
        )
        .unwrap()
        .test
    );
    assert!(
        !parse_project(r#"<Project><!-- <PackageReference Include="Microsoft.NET.Test.Sdk"/> --></Project>"#)
            .unwrap()
            .test
    );
}

#[test]
fn testing_platform_projects_are_test_projects_without_the_test_sdk() {
    let project = |body: &str| {
        let xml = format!(
            r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net11.0</TargetFramework></PropertyGroup>{body}</Project>"#
        );
        parse_project(&xml).unwrap()
    };
    // xUnit v3 on Microsoft.Testing.Platform: an executable with no Microsoft.NET.Test.Sdk.
    let xunit_v3 = project(
        r#"<PropertyGroup><UseMicrosoftTestingPlatformRunner>true</UseMicrosoftTestingPlatformRunner></PropertyGroup><ItemGroup><PackageReference Include="xunit.v3" Version="3.2.0" /></ItemGroup>"#,
    );
    assert!(xunit_v3.executable && xunit_v3.test);
    for body in [
        r#"<ItemGroup><PackageReference Include="xunit.v3" /></ItemGroup>"#,
        r#"<ItemGroup><PackageReference Include="xunit.v3.mtp-v2" /></ItemGroup>"#,
        r#"<ItemGroup><PackageReference Include="TUnit" /></ItemGroup>"#,
        r#"<ItemGroup><PackageReference Include="MSTest" /></ItemGroup>"#,
        r#"<PropertyGroup><IsTestProject>true</IsTestProject></PropertyGroup>"#,
        r#"<PropertyGroup><IsTestingPlatformApplication>true</IsTestingPlatformApplication></PropertyGroup>"#,
        r#"<PropertyGroup><EnableMSTestRunner>true</EnableMSTestRunner></PropertyGroup>"#,
    ] {
        assert!(project(body).test, "{body}");
    }
    let mstest_sdk = parse_project(r#"<Project Sdk="MSTest.Sdk/3.8.0"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>"#).unwrap();
    assert!(mstest_sdk.test);
    // A project that opts out, a library of test helpers, and a framework's companion package.
    for body in [
        r#"<PropertyGroup><IsTestProject>false</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="xunit.v3" /></ItemGroup>"#,
        r#"<ItemGroup><PackageReference Include="xunit.v3.assert" /></ItemGroup>"#,
        r#"<PropertyGroup Condition="'$(CI)'=='true'"><IsTestProject>true</IsTestProject></PropertyGroup>"#,
    ] {
        assert!(!project(body).test, "{body}");
    }
}

#[test]
fn classic_web_application_uses_its_iis_port_not_dotnet_run() {
    let tmp = tempfile::tempdir().unwrap();
    let xml = r#"<Project><PropertyGroup><TargetFrameworkVersion>v4.5</TargetFrameworkVersion>
        <UseIISExpress>true</UseIISExpress><IISUrl>http://localhost:4110/</IISUrl></PropertyGroup>
        <Import Project="$(VSToolsPath)\WebApplications\Microsoft.WebApplication.targets"/></Project>"#;
    assert_eq!(parse_project(xml).unwrap().iis_express_port, Some(4110));
    for invalid in ["0", "70000", "4110/virtual", "4110;cmd"] {
        assert_eq!(parse_project(&xml.replace("4110", invalid)).unwrap().iis_express_port, None);
    }
    write(tmp.path(), "Site/Site.csproj", xml);
    let configs = detect(tmp.path());
    if cfg!(windows) {
        assert_eq!(configs[0].name, "Site (IIS Express)");
        assert_eq!(configs[0].env["OPENIDEA_IIS_PORT"], "4110");
        assert!(configs[0].extras.before_launch.is_empty());
    } else {
        assert!(configs.is_empty());
    }
}

#[test]
fn web_profile_named_after_the_project_precedes_the_unconfigured_run() {
    let tmp = tempfile::tempdir().unwrap();
    write(tmp.path(), "Web/Web.csproj", r#"<Project Sdk="Microsoft.NET.Sdk.Web"/>"#);
    write(
        tmp.path(),
        "Web/Properties/launchSettings.json",
        r#"{"profiles":{"Web":{"commandName":"Project","applicationUrl":"http://localhost:5000"}}}"#,
    );
    let configs = detect(tmp.path());
    assert_eq!(configs[0].name, "Web: Web");
    assert_eq!(configs[1].args.last().unwrap(), "--no-launch-profile");
    let run = resolve(tmp.path(), configs[0].clone()).unwrap();
    assert_eq!(run.env["ASPNETCORE_URLS"], "http://localhost:5000");
}

#[test]
fn profiles_filter_and_preserve_launch_properties() {
    let p = parse_profiles(PROFILES);
    assert_eq!(p.keys().map(String::as_str).collect::<Vec<_>>(), ["http", "https"]);
    assert_eq!(p["http"].application_url, "http://localhost:5165");
    assert_eq!(p["http"].environment_variables["DEMO"], "profile");
    assert_eq!(p["http"].command_line_args, "--message \"hello world\"");
    assert_eq!(p["http"].working_directory, "work");
    assert!(parse_profiles("invalid").is_empty());
    // Visual Studio saves launchSettings.json with a byte order mark.
    assert_eq!(parse_profiles(&format!("\u{feff}{PROFILES}")).len(), 2);
}

#[test]
fn solution_paths_support_windows_separators_folders_and_entities() {
    let sln = "Project(\"{guid}\") = \"App\", \"src\\App\\App.csproj\", \"{guid}\"\nEndProject\nProject(\"{folder}\") = \"Folder\", \"Folder\", \"{guid}\"\nProject(\"{guid}\") = \"External\", \"..\\other\\Other.csproj\", \"{guid}\"";
    assert_eq!(
        solution_projects(sln, false),
        [PathBuf::from("src/App/App.csproj"), PathBuf::from("../other/Other.csproj")]
    );
    let slnx = r#"<Solution><Folder Name="/src/"><Project Path="src\A&amp;B\App.csproj" /></Folder><Project Path="other.vbproj" /></Solution>"#;
    assert_eq!(solution_projects(slnx, true), [PathBuf::from("src/A&B/App.csproj"), PathBuf::from("other.vbproj")]);
    // F# and Visual Basic projects next to C#; other project kinds are left out.
    let mixed = "Project(\"{cs}\") = \"A\", \"A\\A.csproj\", \"{1}\"\nEndProject\nProject(\"{fs}\") = \"B\", \"B\\B.FSPROJ\", \"{2}\"\nEndProject\nProject(\"{vb}\") = \"C\", \"C\\C.vbproj\", \"{3}\"\nEndProject\nProject(\"{cpp}\") = \"D\", \"D\\D.vcxproj\", \"{4}\"";
    assert_eq!(solution_projects(mixed, false), ["A/A.csproj", "B/B.FSPROJ", "C/C.vbproj"].map(PathBuf::from));
    assert!(solution_projects("<Solution><Project", true).is_empty());
}

#[test]
fn detection_deduplicates_projects_and_generates_commands() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    write(root, "src/App/App.csproj", CONSOLE);
    write(root, "src/App/Properties/launchSettings.json", PROFILES);
    write(
        root,
        "demo.slnx",
        r#"<Solution><Project Path="src/App/App.csproj"/><Project Path="../external/Missing.csproj"/></Solution>"#,
    );
    write(
        root,
        "src/Test/Test.csproj",
        r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk"/></ItemGroup></Project>"#,
    );
    write(root, "bin/Ignored.csproj", CONSOLE);
    write(root, "obj/Ignored.csproj", CONSOLE);
    write(root, "node_modules/Ignored.csproj", CONSOLE);
    write(root, "Lib.csproj", "<Project Sdk=\"Microsoft.NET.Sdk\" />");
    let configs = detect(root);
    assert_eq!(configs.len(), 4);
    let app = configs.iter().find(|c| c.extras.params.get("launchProfile").is_some_and(|p| p == "http")).unwrap();
    assert_eq!(
        app.args,
        ["run", "--project", "src/App/App.csproj", "--framework", "net10.0", "--launch-profile", "http"]
    );
    assert_eq!(app.debug_adapter.as_deref(), Some("netcoredbg"));
    assert_eq!(app.extras.before_launch[0].kind, "dotnetBuild");
    let test = configs.iter().find(|c| c.is_test).unwrap();
    assert_eq!(test.kind, "dotnet-test");
    assert_eq!(test.args, ["test", "src/Test/Test.csproj", "--framework", "net10.0"]);
    assert_eq!(test.debug_adapter.as_deref(), Some("netcoredbg"));
    let mut edited = app.clone();
    edited.env.insert("DEMO".into(), "override".into());
    let resolved = resolve(root, edited.clone()).unwrap();
    assert_eq!(resolved.env["DEMO"], "override");
    assert_eq!(resolved.env["ASPNETCORE_URLS"], "http://localhost:5165");
    assert!(resolved.cwd.unwrap().ends_with("src/App/work"));
    edited.extras.params.insert("launchProfile".into(), "https".into());
    let resolved = resolve(root, edited).unwrap();
    assert!(!resolved.env.contains_key("ASPNETCORE_URLS"));
    assert!(resolved.cwd.unwrap().ends_with("src/App"));
}

#[tokio::test]
async fn executable_profile_runs_and_debugs_a_library_through_its_host() {
    let temp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(temp.path()).unwrap();
    write(&root, "Game.slnx", r#"<Solution><Project Path="src/Game/Game.csproj"/></Solution>"#);
    write(
        &root,
        "src/Game/Game.csproj",
        r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>"#,
    );
    write(
        &root,
        "src/Game/Properties/launchSettings.json",
        r#"{"profiles":{
            "host":{"commandName":"Executable","executablePath":"$(MSBuildProjectDirectory)/tools/Editor.exe","workingDirectory":"$(MSBuildProjectDirectory)/work","commandLineArgs":"-project \"$(MSBuildProjectFullPath)\"","environmentVariables":{"GAME_DIR":"$(MSBuildProjectDirectory)","MODE":"profile"}},
            "project":{"commandName":"Project"},
            "missing":{"commandName":"Executable"}
        }}"#,
    );
    let mut configs = detect(&root);
    assert_eq!(configs.len(), 1);
    let mut config = configs.pop().unwrap();
    assert_eq!(config.extras.params["launchProfile"], "host");
    assert_eq!(config.extras.before_launch[0].kind, "dotnetBuild");
    assert_eq!(config.debug_adapter.as_deref(), Some("netcoredbg"));
    config.env.insert("MODE".into(), "override".into());

    let resolved = resolve(&root, config).unwrap();
    let project_dir = root.join("src/Game");
    let host = project_dir.join("tools/Editor.exe");
    assert_eq!(resolved.cwd.as_deref().map(PathBuf::from), Some(project_dir.join("work")));
    assert_eq!(PathBuf::from(&resolved.env["GAME_DIR"]), project_dir);
    assert_eq!(resolved.env["MODE"], "override");
    assert_eq!(resolved.env["DOTNET_LAUNCH_PROFILE"], "host");
    let project_arg = resolved.extras.params["profileArgs"]
        .strip_prefix("-project \"")
        .and_then(|arg| arg.strip_suffix('"'))
        .unwrap();
    assert_eq!(PathBuf::from(project_arg), project_dir.join("Game.csproj"));
    assert_eq!(PathBuf::from(&resolved.extras.params["profileExecutable"]), host);
    assert_eq!(PathBuf::from(ide_run::dotnet::target_path(&root, &resolved).await.unwrap()), host);
}

#[tokio::test]
async fn executable_profile_resolves_a_host_with_spaces_on_path() {
    let temp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(temp.path()).unwrap();
    write(&root, "Game.csproj", r#"<Project Sdk="Microsoft.NET.Sdk"/>"#);
    write(
        &root,
        "Properties/launchSettings.json",
        r#"{"profiles":{"Editor":{"commandName":"Executable","executablePath":"Host App.exe","workingDirectory":"work"}}}"#,
    );
    fs::create_dir(root.join("work")).unwrap();
    write(&root, "tools/Host App.exe", "");
    write(&root, "profile.env", "PATH=../tools\n");
    let host = root.join("tools/Host App.exe");
    let mut config = detect(&root).pop().unwrap();
    config.extras.include_system_env = false;
    config.extras.env_files.push("profile.env".into());
    let resolved = resolve(&root, config.clone()).unwrap();
    let program = PathBuf::from(&resolved.extras.params["profileExecutable"]);
    assert!(program.is_absolute());
    assert_eq!(ide_core::canonicalize(&program).unwrap(), host);
    assert_eq!(PathBuf::from(ide_run::dotnet::target_path(&root, &resolved).await.unwrap()), program);
    fs::remove_file(host).unwrap();
    assert!(resolve(&root, config).unwrap_err().to_string().contains("command not found: Host App.exe"));
}

#[test]
fn executable_profile_rebases_the_host_on_its_working_directory() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    write(root, "engine/Game/Game.csproj", r#"<Project Sdk="Microsoft.NET.Sdk"/>"#);
    write(root, "game/Editor.exe", "");
    write(
        root,
        "engine/Game/Properties/launchSettings.json",
        r#"{"profiles":{"Editor":{"commandName":"Executable","executablePath":"../game/Editor.exe","workingDirectory":"../../game"}}}"#,
    );
    let config = detect(root).pop().unwrap();
    let resolved = resolve(root, config).unwrap();
    assert_eq!(
        ide_core::canonicalize(&resolved.extras.params["profileExecutable"]).unwrap(),
        ide_core::canonicalize(root.join("game/Editor.exe")).unwrap(),
    );
}

#[test]
fn executable_profile_expands_environment_variables_in_its_values() {
    let temp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(temp.path()).unwrap();
    write(&root, "Game.csproj", r#"<Project Sdk="Microsoft.NET.Sdk"/>"#);
    write(
        &root,
        "Properties/launchSettings.json",
        r#"{"profiles":{"Editor":{
            "commandName":"Executable",
            "executablePath":"%GAME_TOOLS%/Editor.exe",
            "workingDirectory":"%GAME_ROOT%/work",
            "commandLineArgs":"--project \"%GAME_ROOT%/Game.sbproj\"",
            "environmentVariables":{"EDITOR_ROOT":"%GAME_ROOT%/editor","UNRESOLVED":"%MISSING%"}
        }}}"#,
    );
    fs::create_dir(root.join("tools")).unwrap();
    fs::create_dir(root.join("work")).unwrap();
    write(&root, "tools/Editor.exe", "");

    let mut config = detect(&root).pop().unwrap();
    config.extras.include_system_env = false;
    config.env.insert("GAME_ROOT".into(), root.to_string_lossy().into_owned());
    config.env.insert("GAME_TOOLS".into(), root.join("tools").to_string_lossy().into_owned());

    let resolved = resolve(&root, config).unwrap();
    assert_eq!(PathBuf::from(&resolved.extras.params["profileExecutable"]), root.join("tools/Editor.exe"));
    assert_eq!(PathBuf::from(resolved.cwd.unwrap()), root.join("work"));
    let project_arg = resolved.extras.params["profileArgs"]
        .strip_prefix("--project \"")
        .and_then(|arg| arg.strip_suffix('"'))
        .unwrap();
    assert_eq!(PathBuf::from(project_arg), root.join("Game.sbproj"));
    assert_eq!(PathBuf::from(resolved.env["EDITOR_ROOT"].as_str()), root.join("editor"));
    assert_eq!(resolved.env["UNRESOLVED"], "%MISSING%");
}

#[test]
fn solution_references_can_reach_projects_outside_the_open_directory() {
    let temp = tempfile::tempdir().unwrap();
    write(temp.path(), "external/App.csproj", CONSOLE);
    write(temp.path(), "open/demo.sln", "Project(\"{guid}\") = \"App\", \"..\\external\\App.csproj\", \"{guid}\"");
    let configs = detect(&temp.path().join("open"));
    assert_eq!(configs.len(), 1);
    assert!(configs[0].args[2].ends_with("external/App.csproj"));
}

#[test]
fn an_xunit_v3_testing_platform_project_gets_a_test_configuration() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    write(
        root,
        "tests/App.Tests/App.Tests.csproj",
        r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net11.0</TargetFramework><UseMicrosoftTestingPlatformRunner>true</UseMicrosoftTestingPlatformRunner></PropertyGroup><ItemGroup><PackageReference Include="xunit.v3" Version="3.2.0" /></ItemGroup></Project>"#,
    );
    let configs = detect(root);
    assert_eq!(configs.len(), 1, "a test project is not also run as an application");
    assert_eq!(configs[0].kind, "dotnet-test");
    assert!(configs[0].is_test);
    assert_eq!(configs[0].extras.params["project"], "tests/App.Tests/App.Tests.csproj");
    assert_eq!(configs[0].args, ["test", "tests/App.Tests/App.Tests.csproj", "--framework", "net11.0"]);
}

#[test]
fn directory_build_props_supplies_inherited_framework_and_test_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    write(
        root,
        "Directory.Build.props",
        r#"<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>"#,
    );
    write(
        root,
        "tests/Directory.Build.props",
        r#"<Project><Import Project="$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', '$(MSBuildThisFileDirectory)../'))" /><PropertyGroup><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="xunit" /></ItemGroup></Project>"#,
    );
    write(
        root,
        "tests/Domain.Tests/Domain.Tests.csproj",
        r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><RootNamespace>Domain.Tests</RootNamespace></PropertyGroup></Project>"#,
    );
    let configs = detect(root);
    assert_eq!(configs.len(), 1);
    assert_eq!(configs[0].kind, "dotnet-test");
    assert!(configs[0].is_test);
    assert_eq!(configs[0].debug_adapter.as_deref(), Some("netcoredbg"));
    assert_eq!(configs[0].extras.params["framework"], "net8.0");
    assert_eq!(configs[0].args, ["test", "tests/Domain.Tests/Domain.Tests.csproj", "--framework", "net8.0"]);
}

/// The project files `dotnet new` writes for F# and Visual Basic (SDK 11), by kind.
fn templates(lang: &str) -> [(&'static str, String, bool, bool); 5] {
    let exe = r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>"#;
    let winexe = r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>WinExe</OutputType><TargetFrameworks>net11.0;net10.0</TargetFrameworks></PropertyGroup></Project>"#;
    let library = r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>"#;
    let web = r#"<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>"#;
    let test = format!(
        r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework><IsPackable>false</IsPackable></PropertyGroup><ItemGroup><Compile Include="{lang}"/></ItemGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.14.1"/><PackageReference Include="xunit" Version="2.9.3"/></ItemGroup></Project>"#
    );
    [
        ("Exe", exe.into(), true, false),
        ("WinExe", winexe.into(), true, false),
        ("Library", library.into(), false, false),
        ("Web", web.into(), true, false),
        ("Test", test, false, true),
    ]
}

#[test]
fn fsharp_and_vb_projects_follow_the_csharp_rules() {
    for ext in ["fsproj", "vbproj"] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for (kind, xml, _, _) in templates(ext) {
            write(root, &format!("{kind}/{kind}.{ext}"), &xml);
        }
        // Not a project file.
        write(root, &format!("Exe/Exe.{ext}.user"), "<Project/>");
        let configs = detect(root);
        for (kind, _, run, test) in templates(ext) {
            let own: Vec<_> =
                configs.iter().filter(|c| c.extras.params["project"] == format!("{kind}/{kind}.{ext}")).collect();
            assert_eq!(own.len(), usize::from(run || test), "{ext} {kind}");
            for c in own {
                assert_eq!(c.kind, if test { "dotnet-test" } else { "dotnet" }, "{ext} {kind}");
                assert_eq!(c.debug_adapter.as_deref(), Some("netcoredbg"), "{ext} {kind}");
            }
        }
        let multi = configs.iter().find(|c| c.name == "WinExe (.NET Project)").unwrap();
        assert_eq!(multi.extras.params["frameworks"], "net11.0;net10.0");
        assert_eq!(multi.args[3..5], ["--framework", "net11.0"]);
    }
}

#[test]
fn launch_profiles_are_read_where_dotnet_run_reads_them() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let exe = templates("x")[0].1.clone();
    for (project, folder) in [("f/F.fsproj", "f/Properties"), ("v/V.vbproj", "v/My Project")] {
        write(root, project, &exe);
        write(root, &format!("{folder}/launchSettings.json"), PROFILES);
    }
    // `dotnet run` ignores a Visual Basic project's `Properties` folder.
    write(root, "w/W.vbproj", &exe);
    write(root, "w/Properties/launchSettings.json", PROFILES);
    let configs = detect(root);
    let names: Vec<_> = configs.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names.iter().filter(|n| !n.starts_with("W")).count(), 6, "the default and two profiles each: {names:?}");
    assert_eq!(names.iter().filter(|n| n.starts_with("W")).count(), 1, "{names:?}");
    for project in ["f/F.fsproj", "v/V.vbproj"] {
        let config = configs
            .iter()
            .find(|c| c.extras.params["project"] == project && c.extras.params["launchProfile"] == "http")
            .unwrap();
        let resolved = resolve(root, config.clone()).unwrap();
        assert_eq!(resolved.env["DEMO"], "profile", "{project}");
    }
}

#[test]
fn mixed_solutions_with_spaces_and_non_ascii_paths() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("open");
    let exe = templates("x")[0].1.clone();
    for project in ["我的 应用/应用.fsproj", "Ünï code/Vb App.vbproj", "cs/Cs.csproj"] {
        write(temp.path(), &format!("outside/{project}"), &exe);
    }
    write(
        &root,
        "all.slnx",
        r#"<Solution><Folder Name="/src/"><Project Path="../outside/我的 应用/应用.fsproj"/></Folder><Project Path="..\outside\cs\Cs.csproj"/></Solution>"#,
    );
    write(&root, "vb.sln", "Project(\"{vb}\") = \"Vb App\", \"..\\outside\\Ünï code\\Vb App.vbproj\", \"{1}\"");
    let configs = detect(&root);
    let mut names: Vec<_> = configs.iter().map(|c| c.name.as_str()).collect();
    names.sort_unstable();
    assert_eq!(names, ["Cs (.NET Project)", "Vb App (.NET Project)", "应用 (.NET Project)"]);
}

#[test]
fn detection_skips_dependency_and_build_trees_without_dropping_deep_projects() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    // Deeply nested project without a solution near the root is still discovered.
    write(root, "services/billing/api/src/Billing.Api/Billing.Api.csproj", CONSOLE);
    for skipped in ["venv", "VENV", "__pycache__", "out", "Pods", "Carthage", "SourcePackages", "DerivedData"] {
        write(root, &format!("{skipped}/Ignored.csproj"), CONSOLE);
    }
    let configs = detect(root);
    let projects: Vec<&str> = configs.iter().map(|c| c.extras.params["project"].as_str()).collect();
    assert_eq!(projects, ["services/billing/api/src/Billing.Api/Billing.Api.csproj"]);
}

#[test]
fn aspire_app_hosts_are_recognised_the_way_msbuild_marks_them() {
    let package = |id: &str| format!(r#"<ItemGroup><PackageReference Include="{id}" Version="17.0.1" /></ItemGroup>"#);
    let flag = |value: &str| format!("<PropertyGroup><IsAspireHost>{value}</IsAspireHost></PropertyGroup>");
    for (sdk, body, aspire_host) in [
        ("Aspire.AppHost.Sdk/13.6.5", String::new(), true),
        // Aspire 9: the AppHost SDK next to the .NET one.
        ("Microsoft.NET.Sdk", r#"<Sdk Name="Aspire.AppHost.Sdk" Version="9.5.2" />"#.into(), true),
        ("Microsoft.NET.Sdk", flag("true"), true),
        // The `aspire-apphost` template of Aspire 17: only the package.
        ("Microsoft.NET.Sdk", package("Aspire.Hosting.AppHost"), true),
        ("Microsoft.NET.Sdk", package("aspire.hosting.apphost"), true),
        ("Microsoft.NET.Sdk", flag("false") + &package("Aspire.Hosting.AppHost"), false),
        ("Microsoft.NET.Sdk", package("Aspire.Hosting.Testing"), false),
        ("Microsoft.NET.Sdk.Web", package("Aspire.StackExchange.Redis"), false),
        ("Microsoft.NET.Sdk", r#"<!-- <Sdk Name="Aspire.AppHost.Sdk" /> -->"#.into(), false),
    ] {
        let xml = format!(r#"<Project Sdk="{sdk}">{body}</Project>"#);
        assert_eq!(parse_project(&xml).unwrap().aspire_host, aspire_host, "{xml}");
    }
}

#[test]
fn resolving_marks_only_aspire_app_host_configurations() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/aspire-app");
    let configs = detect(&root);
    let resolved = |project: &str, profile: &str| {
        let mut config = configs
            .iter()
            .find(|c| c.extras.params["project"] == project && c.extras.params["launchProfile"] == profile)
            .unwrap_or_else(|| panic!("no configuration for {project} {profile}"))
            .clone();
        // A configuration saved while its project was an AppHost loses the mark with it.
        config.extras.params.insert("aspireHost".into(), "true".into());
        resolve(&root, config).unwrap()
    };
    for profile in ["", "http", "https"] {
        let host = resolved("AppHost/AppHost.csproj", profile);
        assert_eq!(host.extras.params["aspireHost"], "true", "{profile}");
    }
    assert!(!resolved("Api/Api.csproj", "http").extras.params.contains_key("aspireHost"));
}
