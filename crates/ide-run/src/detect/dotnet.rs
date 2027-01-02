//! Runnable .NET projects and launch profiles, without a solution model.

use crate::{
    RunConfig,
    dotnet::{is_project_file, parse_project_file, profiles, solution_projects},
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

fn is_skipped_dir(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with('.')
        || matches!(
            lower.as_str(),
            "bin"
                | "obj"
                | "node_modules"
                | "target"
                | "build"
                | "dist"
                | "vendor"
                | "packages"
                | "out"
                | "venv"
                | "__pycache__"
                | "sourcepackages"
                | "pods"
                | "carthage"
                | "deriveddata"
        )
        || ide_workspace::unreal::GENERATED_DIRS.iter().any(|dir| dir.eq_ignore_ascii_case(&lower))
}

pub(crate) fn detect(root: &Path, out: &mut Vec<RunConfig>) {
    let mut dirs = vec![root.to_path_buf()];
    let mut projects = BTreeSet::new();
    while let Some(dir) = dirs.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else { continue };
            let file_name = entry.file_name();
            if file_type.is_dir() {
                // Case-insensitive: Unreal's generated trees (`Binaries`, `Intermediate`, …) hold
                // tens of thousands of files and copies of the engine's own tool projects.
                if !is_skipped_dir(&file_name.to_string_lossy()) {
                    dirs.push(entry.path());
                }
            } else if file_type.is_file() {
                let name_path = Path::new(&file_name);
                if is_project_file(name_path) {
                    projects.insert(entry.path());
                    continue;
                }
                let Some(ext) = name_path.extension().and_then(|e| e.to_str()) else { continue };
                if (ext.eq_ignore_ascii_case("sln") || ext.eq_ignore_ascii_case("slnx"))
                    && let Ok(src) = fs::read_to_string(entry.path())
                {
                    for project in solution_projects(&src, ext.eq_ignore_ascii_case("slnx")) {
                        projects.insert(dir.join(project));
                    }
                }
            }
        }
    }
    let root = ide_core::canonicalize(root).unwrap_or_else(|_| root.into());
    let projects: BTreeSet<_> = projects.into_iter().filter_map(|p| ide_core::canonicalize(p).ok()).collect();
    for path in projects {
        let Some(project) = parse_project_file(&path, &root) else { continue };
        let rel = path.strip_prefix(&root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
        let name = path.file_stem().unwrap_or_default().to_string_lossy();
        if cfg!(windows)
            && let Some(port) = project.iis_express_port
            && path.starts_with(&root)
        {
            let title = format!("{name} (IIS Express)");
            // A project's saved IIS launcher may have its own restore, port or browser steps.
            if !crate::load_user_configs(&root).is_ok_and(|saved| saved.iter().any(|c| c.name == title)) {
                let mut run = super::config(
                    format!("iis:run:{rel}"),
                    title,
                    "shell",
                    "powershell.exe",
                    &["-NoProfile", "-NonInteractive", "-Command", include_str!("iis_express.ps1")],
                );
                run.cwd = path.parent().map(|dir| dir.to_owned().into());
                run.env.insert("OPENIDEA_WEB_PROJECT".into(), path.to_string_lossy().into_owned());
                run.env.insert("OPENIDEA_IIS_PORT".into(), port.to_string());
                out.push(run);
            }
        }
        let profiles = profiles(&path);
        let mut params = BTreeMap::from([
            ("project".into(), rel.clone()),
            ("framework".into(), project.frameworks.first().cloned().unwrap_or_default()),
            ("frameworks".into(), project.frameworks.join(";")),
            ("profiles".into(), serde_json::to_string(&profiles).unwrap_or_default()),
            ("launchProfile".into(), String::new()),
            ("programArgs".into(), String::new()),
        ]);
        let preferred = profiles
            .get(name.as_ref())
            .is_some_and(|profile| profile.command_name == "Project" && !profile.application_url.is_empty());
        if project.executable && !project.test {
            if preferred {
                params.insert("launchProfile".into(), name.to_string());
                out.push(detected(&rel, &name, &name, params.clone(), false));
                params.insert("launchProfile".into(), String::new());
            }
            out.push(detected(&rel, &name, "", params.clone(), false));
        }
        for (name_of_profile, profile) in &profiles {
            if preferred && name_of_profile == name.as_ref() {
                continue;
            }
            if (project.executable && !project.test) || profile.is_executable() {
                params.insert("launchProfile".into(), name_of_profile.clone());
                out.push(detected(&rel, &name, name_of_profile, params.clone(), false));
            }
        }
        if project.test {
            params.insert("launchProfile".into(), String::new());
            out.push(detected(&rel, &name, "", params, true));
        }
    }
}

fn detected(project: &str, name: &str, profile: &str, params: BTreeMap<String, String>, test: bool) -> RunConfig {
    let op = if test { "test" } else { "run" };
    let mut config = super::config(
        format!("dotnet:{project}:{op}:{profile}"),
        if test {
            format!("dotnet test ({name})")
        } else if profile.is_empty() {
            format!("{name} (.NET Project)")
        } else {
            format!("{name}: {profile}")
        },
        if test { "dotnet-test" } else { "dotnet" },
        "dotnet",
        &[],
    );
    config.args = command_args(&params, test);
    config.is_test = test;
    config.debug_adapter = Some("netcoredbg".into());
    config.extras.params = params;
    if !test {
        config.extras.before_launch.push(crate::BeforeLaunchTask { kind: "dotnetBuild".into(), ..Default::default() });
    }
    config
}

fn command_args(params: &BTreeMap<String, String>, test: bool) -> Vec<String> {
    let mut args = if test {
        vec!["test".into(), params.get("project").cloned().unwrap_or_default()]
    } else {
        vec!["run".into(), "--project".into(), params.get("project").cloned().unwrap_or_default()]
    };
    if let Some(framework) = params.get("framework").filter(|s| !s.is_empty()) {
        args.extend(["--framework".into(), framework.clone()]);
    }
    if !test {
        if let Some(profile) = params.get("launchProfile").filter(|s| !s.is_empty()) {
            args.extend(["--launch-profile".into(), profile.clone()]);
        } else {
            args.push("--no-launch-profile".into());
        }
    }
    args
}
