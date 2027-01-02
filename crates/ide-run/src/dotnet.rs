//! Lightweight .NET project discovery; MSBuild remains the authority for build outputs.

use crate::RunConfig;
use ide_core::{IdeError, IdeResult};
use quick_xml::{Reader, XmlVersion, events::Event};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Default, PartialEq)]
pub struct Project {
    pub executable: bool,
    pub frameworks: Vec<String>,
    pub test: bool,
    /// A .NET Aspire AppHost: it starts the other services and serves the Aspire Dashboard.
    pub aspire_host: bool,
    /// Classic ASP.NET application served at an HTTP localhost URL by IIS Express.
    pub iis_express_port: Option<u16>,
}

#[derive(Default)]
struct Element {
    name: String,
    attrs: BTreeMap<String, String>,
    text: String,
    conditional: bool,
}

fn elements(xml: &str) -> Option<Vec<Element>> {
    let mut reader = Reader::from_str(xml);
    let mut out: Vec<Element> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    loop {
        let event = reader.read_event().ok()?;
        let empty = matches!(&event, Event::Empty(_));
        match event {
            Event::Start(tag) | Event::Empty(tag) => {
                let attrs: BTreeMap<_, _> = tag
                    .attributes()
                    .map(|a| {
                        let a = a.ok()?;
                        Some((
                            a.key.as_ref().to_owned(),
                            a.normalized_value(XmlVersion::Implicit1_0).ok()?.into_owned(),
                        ))
                    })
                    .collect::<Option<_>>()?;
                let conditional = attrs.contains_key("Condition") || stack.last().is_some_and(|i| out[*i].conditional);
                out.push(Element {
                    name: tag.local_name().as_ref().to_owned(),
                    attrs,
                    conditional,
                    ..Default::default()
                });
                // Empty elements have no corresponding End event.
                if !empty {
                    stack.push(out.len() - 1);
                }
            }
            Event::End(_) => {
                stack.pop()?;
            }
            Event::Text(text) => {
                if let Some(i) = stack.last() {
                    out[*i].text.push_str(&text.xml_content(XmlVersion::Implicit1_0));
                }
            }
            Event::CData(text) => {
                if let Some(i) = stack.last() {
                    out[*i].text.push_str(text.as_ref());
                }
            }
            Event::GeneralRef(reference) => {
                let name = reference.as_ref();
                let escaped = format!("&{name};");
                if let Some(i) = stack.last() {
                    out[*i].text.push_str(&quick_xml::escape::unescape(&escaped).ok()?);
                }
            }
            Event::Eof => return stack.is_empty().then_some(out),
            _ => {}
        }
    }
}

pub fn parse_project(xml: &str) -> Option<Project> {
    let tags = elements(xml)?;
    parse_project_tags(&tags)
}

/// Parses a project file together with ancestor `Directory.Build.props` files under `root`
/// (following MSBuild's rule: stop at the nearest `Directory.Build.props` unless it chains upward
/// with `GetPathOfFileAbove`).
pub fn parse_project_file(path: &Path, root: &Path) -> Option<Project> {
    let xml = fs::read_to_string(path).ok()?;
    let project_tags = elements(&xml)?;
    if project_tags.first()?.name != "Project" {
        return None;
    }
    let mut props = Vec::new();
    let mut dir = path.parent();
    while let Some(d) = dir {
        if !d.starts_with(root) {
            break;
        }
        let candidate = d.join("Directory.Build.props");
        if let Ok(src) = fs::read_to_string(&candidate) {
            let chains = src.contains("GetPathOfFileAbove");
            if let Some(tags) = elements(&src) {
                props.push(tags);
            }
            if !chains {
                break;
            }
        }
        dir = d.parent();
    }
    if props.is_empty() {
        return parse_project_tags(&project_tags);
    }
    let mut combined = Vec::new();
    for tags in props.into_iter().rev() {
        combined.extend(tags);
    }
    combined.extend(project_tags);
    parse_project_tags(&combined)
}

fn parse_project_tags(tags: &[Element]) -> Option<Project> {
    if tags.first()?.name != "Project" {
        return None;
    }
    let property = |name: &str| tags.iter().rev().find(|t| t.name == name && !t.conditional).map(|t| t.text.trim());
    let uses_sdk = |name: &str| {
        tags.iter().any(|t| {
            t.attrs
                .get("Sdk")
                .or_else(|| (t.name == "Sdk").then(|| t.attrs.get("Name")).flatten())
                .is_some_and(|s| s.split(';').any(|sdk| sdk.split('/').next().is_some_and(|n| n.trim() == name)))
        })
    };
    let web = uses_sdk("Microsoft.NET.Sdk.Web");
    let executable = match property("OutputType") {
        Some(output) => output.eq_ignore_ascii_case("exe") || output.eq_ignore_ascii_case("winexe"),
        None => web,
    };
    let frameworks = property("TargetFramework")
        .filter(|v| !v.is_empty())
        .or_else(|| property("TargetFrameworks"))
        .unwrap_or_default()
        .split(';')
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .collect();
    let packages: Vec<&str> = tags
        .iter()
        .filter(|t| t.name == "PackageReference")
        .filter_map(|t| t.attrs.get("Include").or_else(|| t.attrs.get("Update")))
        .map(|v| v.trim())
        .collect();
    let flag = |name: &str| property(name).map(|v| v.eq_ignore_ascii_case("true"));
    // Microsoft.Testing.Platform test projects (xUnit v3, MSTest runner, TUnit) are executables
    // that need not reference Microsoft.NET.Test.Sdk.
    let testing_platform = [
        "IsTestingPlatformApplication",
        "TestingPlatformDotnetTestSupport",
        "EnableMSTestRunner",
        "UseMicrosoftTestingPlatformRunner",
    ]
    .into_iter()
    .any(|name| flag(name) == Some(true))
        || packages.iter().any(|p| p.to_ascii_lowercase().starts_with("xunit.v3.mtp"));
    let test = flag("IsTestProject") == Some(true)
        || testing_platform
        || (flag("IsTestProject") != Some(false)
            && (uses_sdk("MSTest.Sdk") || packages.iter().any(|p| is_test_framework_package(p))));
    // `Aspire.AppHost.Sdk` and the `Aspire.Hosting.AppHost` package both set `IsAspireHost`.
    let aspire_host = flag("IsAspireHost").unwrap_or_else(|| {
        uses_sdk("Aspire.AppHost.Sdk") || packages.iter().any(|p| p.eq_ignore_ascii_case("Aspire.Hosting.AppHost"))
    });
    let iis_express_port = if !web
        && flag("UseIISExpress") == Some(true)
        && property("TargetFrameworkVersion").is_some_and(|v| v.starts_with("v4."))
        && tags.iter().any(|t| {
            t.name == "Import"
                && t.attrs.get("Project").is_some_and(|p| p.ends_with("Microsoft.WebApplication.targets"))
        }) {
        property("IISUrl")
            .and_then(|url| url.strip_prefix("http://localhost:"))
            .and_then(|port| port.trim_end_matches('/').parse().ok())
            .filter(|port| *port != 0)
    } else {
        None
    };
    Some(Project { executable, frameworks, test, aspire_host, iis_express_port })
}

/// A package only a test project references: the test SDK, or a test framework's main package.
fn is_test_framework_package(id: &str) -> bool {
    ["Microsoft.NET.Test.Sdk", "MSTest", "NUnit", "xunit", "xunit.v3", "TUnit"]
        .iter()
        .any(|p| id.eq_ignore_ascii_case(p))
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Profile {
    pub command_name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub executable_path: String,
    pub command_line_args: String,
    pub working_directory: String,
    pub application_url: String,
    pub environment_variables: BTreeMap<String, String>,
}

impl Profile {
    pub(crate) fn is_executable(&self) -> bool {
        self.command_name == "Executable" && !self.executable_path.trim().is_empty()
    }
}

pub fn parse_profiles(json: &str) -> BTreeMap<String, Profile> {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&ide_core::jsonc::strip(json)) else {
        return BTreeMap::new();
    };
    json["profiles"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, value)| {
            let profile: Profile = serde_json::from_value(value.clone()).ok()?;
            (profile.command_name == "Project" || profile.is_executable()).then(|| (name.clone(), profile))
        })
        .collect()
}

/// An MSBuild project file of C#, F# or Visual Basic.
pub(crate) fn is_project_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| ["csproj", "fsproj", "vbproj"].iter().any(|ext| e.eq_ignore_ascii_case(ext)))
}

pub fn solution_projects(src: &str, xml: bool) -> Vec<PathBuf> {
    let paths: Vec<String> = if xml {
        elements(src)
            .unwrap_or_default()
            .into_iter()
            .filter(|e| e.name == "Project")
            .filter_map(|mut e| e.attrs.remove("Path"))
            .collect()
    } else {
        src.lines()
            .filter_map(|line| {
                let line = line.trim();
                if !line.starts_with("Project(") {
                    return None;
                }
                Some(line.split_once('=')?.1.split('"').nth(3)?.to_owned())
            })
            .collect()
    };
    paths.into_iter().map(|p| PathBuf::from(p.replace('\\', "/"))).filter(|p| is_project_file(p)).collect()
}

pub(crate) fn profiles(project: &Path) -> BTreeMap<String, Profile> {
    // Where `dotnet run` looks: Visual Basic keeps its properties folder as `My Project`.
    let vb = project.extension().is_some_and(|e| e.eq_ignore_ascii_case("vbproj"));
    let folder = if vb { "My Project" } else { "Properties" };
    project
        .parent()
        .and_then(|p| fs::read_to_string(p.join(folder).join("launchSettings.json")).ok())
        .map(|s| parse_profiles(&s))
        .unwrap_or_default()
}

fn expand_project_macros(value: &str, project: &Path, directory: &Path) -> String {
    static MACROS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"\$\((MSBuildProjectDirectory|MSBuildProjectFullPath|ProjectDir)\)").unwrap()
    });
    MACROS
        .replace_all(value, |capture: &regex::Captures<'_>| match &capture[1] {
            "MSBuildProjectFullPath" => project.to_string_lossy().into_owned(),
            "ProjectDir" => format!("{}{}", directory.display(), std::path::MAIN_SEPARATOR),
            _ => directory.to_string_lossy().into_owned(),
        })
        .into_owned()
}

fn expand_environment_variables(value: &str, variables: &BTreeMap<String, String>) -> String {
    let mut expanded = String::with_capacity(value.len());
    let mut offset = 0;
    while offset < value.len() {
        if value.as_bytes()[offset] == b'%'
            && let Some(end) = value[offset + 1..].find('%')
            && end > 0
        {
            let name = &value[offset + 1..offset + 1 + end];
            let replacement = if cfg!(windows) {
                variables.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value)
            } else {
                variables.get(name)
            };
            if let Some(replacement) = replacement {
                expanded.push_str(replacement);
            } else {
                expanded.push_str(&value[offset..offset + end + 2]);
            }
            offset += end + 2;
            continue;
        }
        let ch = value[offset..].chars().next().unwrap();
        expanded.push(ch);
        offset += ch.len_utf8();
    }
    expanded
}

/// Resolves the selected profile afresh so changing project/profile never reuses stale values.
pub fn resolve(root: &Path, mut config: RunConfig) -> IdeResult<RunConfig> {
    let params = &config.extras.params;
    let project = params
        .get("project")
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| IdeError::invalid("Select a .NET project"))?;
    let project = ide_core::canonicalize(root.join(project))?;
    let dir = project.parent().ok_or_else(|| IdeError::invalid("Invalid .NET project path"))?;
    let profile_name = params.get("launchProfile").cloned().unwrap_or_default();
    let profile = if profile_name.is_empty() {
        Profile::default()
    } else {
        profiles(&project).remove(&profile_name).ok_or_else(|| {
            IdeError::invalid(format!(".NET launch profile '{profile_name}' is missing or not runnable"))
        })?
    };
    let executable = profile.is_executable();
    let inherited_env = executable.then(|| crate::process::expansion_env(root, &config)).transpose()?;
    let expand = |value: String| {
        if let Some(inherited_env) = &inherited_env {
            let value = expand_environment_variables(&value, inherited_env);
            expand_project_macros(&value, &project, dir)
        } else {
            value
        }
    };
    let mut env = profile.environment_variables;
    for value in env.values_mut() {
        *value = expand(value.clone());
    }
    if !profile.application_url.is_empty() {
        env.insert("ASPNETCORE_URLS".into(), profile.application_url);
    }
    if !profile_name.is_empty() {
        env.insert("DOTNET_LAUNCH_PROFILE".into(), profile_name);
    }
    env.extend(config.env);
    config.env = env;
    let cwd = config.cwd.map(|p| root.join(&*p)).unwrap_or_else(|| {
        let working = expand(profile.working_directory);
        if working.is_empty() { dir.into() } else { dir.join(working) }
    });
    config.cwd = Some(cwd.clone().into());
    config.extras.params.remove("profileExecutable");
    if executable {
        let host = expand(profile.executable_path.trim().to_owned());
        let host = if host.contains(['/', '\\']) {
            cwd.join(host)
        } else {
            crate::process::resolve_launch_executable(root, &config, &host)?
        };
        config.extras.params.insert("profileExecutable".into(), host.to_string_lossy().into_owned());
    } else if config.command == "dotnet"
        && config.extras.include_system_env
        && !config.env.keys().any(|k| k.eq_ignore_ascii_case("PATH"))
    {
        let search = ide_core::tool_path::search_path_in(&cwd);
        let primary = ide_core::process::find_executable("dotnet", &search);
        if let Some(local) = ide_core::tool_path::local_dotnet(&cwd, primary.as_deref()) {
            let bin = local.parent().unwrap();
            config.env.entry("DOTNET_ROOT".into()).or_insert_with(|| bin.to_string_lossy().into_owned());
            let dirs = std::iter::once(bin.to_owned()).chain(std::env::split_paths(&search));
            if let Ok(path) = std::env::join_paths(dirs) {
                config.env.insert("PATH".into(), path.to_string_lossy().into_owned());
            }
            config.command = local.to_string_lossy().into_owned();
        }
    }
    config.extras.params.insert("project".into(), project.to_string_lossy().into_owned());
    config.extras.params.insert("profileArgs".into(), expand(profile.command_line_args));
    // Tells the run and debug consoles to look for the Aspire Dashboard's address.
    if parse_project_file(&project, &ide_core::canonicalize(root)?).is_some_and(|p| p.aspire_host) {
        config.extras.params.insert("aspireHost".into(), "true".into());
    } else {
        config.extras.params.remove("aspireHost");
    }
    Ok(config)
}

/// Uses an Executable profile's host or queries MSBuild for the evaluated project output.
pub async fn target_path(root: &Path, config: &RunConfig) -> IdeResult<String> {
    let params = &config.extras.params;
    if let Some(host) = params.get("profileExecutable") {
        return Ok(host.clone());
    }
    let project = params.get("project").ok_or_else(|| IdeError::invalid("Select a .NET project"))?;
    let mut args = vec![
        "msbuild".to_owned(),
        root.join(project).to_string_lossy().into_owned(),
        "-nologo".into(),
        "-getProperty:TargetPath".into(),
        "-p:Configuration=Debug".into(),
    ];
    if let Some(framework) = params.get("framework").filter(|s| !s.is_empty()) {
        args.push(format!("-p:TargetFramework={framework}"));
    }
    let mut command = std::process::Command::new(&config.command);
    command.args(args).current_dir(root);
    if !config.extras.include_system_env {
        ide_core::process::prepare(&mut command);
        command.env_clear();
    } else {
        command.envs(ide_core::process::shell_env_in(root));
    }
    command.envs(crate::resolved_env(root, config)?);
    if config.extras.include_system_env {
        command = ide_core::process::prepare_tool_async(command, None).await?;
    }
    let mut command = tokio::process::Command::from(command);
    command.kill_on_drop(true);
    let output = tokio::time::timeout(std::time::Duration::from_secs(30), command.output())
        .await
        .map_err(|_| IdeError::unavailable(".NET output resolution timed out"))??;
    if !output.status.success() {
        return Err(IdeError::invalid(format!(
            ".NET output resolution failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )));
    }
    let target = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if target.is_empty() || !Path::new(&target).is_file() {
        return Err(IdeError::invalid(
            ".NET build output is missing; run dotnet build before running, debugging or profiling",
        ));
    }
    Ok(target)
}
