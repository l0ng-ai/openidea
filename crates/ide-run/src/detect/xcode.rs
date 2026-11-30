//! Xcode schemes: one configuration per scheme that builds its app and runs it on the iOS
//! Simulator or the Mac (see [`crate::xcode::prepare`]). A workspace next to the projects builds them all,
//! so its schemes and theirs are built through it.

use super::{ConfigExt, config};
use crate::RunConfig;
use crate::xcode::{XcodeScheme, schemes};
use std::path::Path;

/// A folder holding an Xcode project or workspace, other than the `ios/` / `macos/` host app
/// of a Flutter or React Native project, which that project's own tooling runs.
pub(super) fn is_project(dir: &Path) -> bool {
    let hosted = dir.parent().is_some_and(|p| p.join("pubspec.yaml").is_file() || p.join("package.json").is_file());
    !hosted
        && std::fs::read_dir(dir).is_ok_and(|entries| {
            entries.flatten().any(|e| e.path().extension().is_some_and(|x| x == "xcodeproj" || x == "xcworkspace"))
        })
}

pub(super) fn detect(dir: &Path, out: &mut Vec<RunConfig>) {
    let found = schemes(dir);
    let workspace = found.iter().map(|s| &s.container).find(|c| c.extension().is_some_and(|x| x == "xcworkspace"));
    for scheme in &found {
        let container = workspace.unwrap_or(&scheme.container);
        let container = container.strip_prefix(dir).unwrap_or(container).to_string_lossy().into_owned();
        out.push(scheme_config(scheme, &container));
    }
}

fn scheme_config(scheme: &XcodeScheme, container: &str) -> RunConfig {
    let flag = if container.ends_with(".xcworkspace") { "-workspace" } else { "-project" };
    let mut args = vec![flag, container, "-scheme", &scheme.name];
    if let Some(configuration) = &scheme.launch_configuration {
        args.extend(["-configuration", configuration]);
    }
    let mut c =
        config(format!("xcode:run:{container}:{}", scheme.name), scheme.name.clone(), "xcode", "xcodebuild", &args)
            .debug("lldb-dap");
    let params = &mut c.extras.params;
    params.insert("container".into(), container.to_owned());
    params.insert("scheme".into(), scheme.name.clone());
    params.extend(scheme.launch_configuration.clone().map(|v| ("configuration".to_owned(), v)));
    if !scheme.arguments.is_empty() {
        params.insert("arguments".into(), scheme.arguments.join(" "));
    }
    c.env = scheme.environment.iter().cloned().collect();
    c
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_configuration_per_scheme_built_through_the_workspace() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/xcode");
        assert!(is_project(&root));
        let mut out = Vec::new();
        detect(&root, &mut out);
        let ids: Vec<_> = out.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                "xcode:run:App.xcworkspace:App",
                "xcode:run:App.xcworkspace:Scratch",
                "xcode:run:App.xcworkspace:Everything"
            ]
        );

        let app = &out[0];
        assert_eq!((app.kind.as_str(), app.command.as_str()), ("xcode", "xcodebuild"));
        assert_eq!(app.debug_adapter.as_deref(), Some("lldb-dap"));
        assert_eq!(app.args, ["-workspace", "App.xcworkspace", "-scheme", "App", "-configuration", "Staging"]);
        assert_eq!(app.extras.params["container"], "App.xcworkspace");
        assert_eq!(app.extras.params["configuration"], "Staging");
        assert_eq!(app.extras.params["arguments"], "-com.apple.CoreData.SQLDebug 1 --name=\"A & B\"");
        assert_eq!(app.env["API_HOST"], "localhost:8080");
        assert!(!app.extras.params.contains_key(crate::xcode::SIMULATOR_PARAM));
    }
}
