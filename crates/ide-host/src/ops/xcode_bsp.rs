//! Code insight for Xcode projects: sourcekit-lsp doesn't read `.xcodeproj` / `.xcworkspace`
//! files, it gets their build settings from a Build Server Protocol server named in
//! `.bsp/*.json` or the legacy `buildServer.json`. The IDE neither bundles nor installs a BSP
//! server: it offers to run the one on `PATH` (xcode-build-server, sourcekit-xcode-bsp) to write
//! the config, then restarts sourcekit-lsp.
use crate::Host;
use ide_command::command;
use ide_core::{IdeError, IdeResult};
use serde::Serialize;
use specta::Type;
use std::path::Path;
use std::process::{Command, Stdio};

/// The generators, in order of preference, and their arguments for `container`.
const TOOLS: [&str; 2] = ["xcode-build-server", "sourcekit-xcode-bsp"];

fn tool_args(tool: &str, container: &str) -> Vec<String> {
    if tool == "sourcekit-xcode-bsp" {
        // Detects the workspace or project in the working directory itself.
        return vec!["init".into()];
    }
    let flag = if container.ends_with(".xcworkspace") { "-workspace" } else { "-project" };
    // Without `-scheme` it binds the scheme built last.
    vec!["config".into(), flag.into(), container.into()]
}

/// An Xcode project without a BSP config, at the project root.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct XcodeBspSetup {
    /// The `.xcworkspace` (preferred) or `.xcodeproj` the config is generated for.
    pub container: String,
    /// The generator found on `PATH`; `None`: neither is installed.
    pub tool: Option<String>,
}

/// `name` is an Xcode bundle directly in the root, not a path or an option.
fn is_container_name(name: &str) -> bool {
    !name.starts_with(['-', '.'])
        && !name.contains(['/', '\\'])
        && (name.ends_with(".xcworkspace") || name.ends_with(".xcodeproj"))
}

/// The `.xcworkspace` (else `.xcodeproj`) at `root` when `root` has no BSP config.
fn unconfigured_container(root: &Path) -> Option<String> {
    if root.join("buildServer.json").exists() || root.join(".bsp").is_dir() {
        return None;
    }
    let mut names: Vec<String> = std::fs::read_dir(root)
        .ok()?
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    names.sort();
    let find = |ext: &str| names.iter().find(|n| n.ends_with(ext)).cloned();
    find(".xcworkspace").or_else(|| find(".xcodeproj"))
}

/// What the project root needs for code insight in its Xcode project; `None` when it has no
/// Xcode project, or already has a BSP config.
#[command(trust = trusted)]
pub fn xcode_bsp_setup(host: &Host, window: &str) -> IdeResult<Option<XcodeBspSetup>> {
    let root = host.project(window)?.root.clone();
    let Some(container) = unconfigured_container(&root) else { return Ok(None) };
    let search = ide_core::tool_path::search_path_in(&root);
    let tool =
        TOOLS.iter().find(|t| ide_core::tool_path::find_command(t, &search, &root).is_some()).map(|t| t.to_string());
    Ok(Some(XcodeBspSetup { container, tool }))
}

/// Writes the BSP config at the project root with `tool`, then restarts the project's
/// sourcekit-lsp so it reads it.
#[command(trust = trusted)]
pub async fn xcode_bsp_generate(host: &Host, window: &str, tool: String, container: String) -> IdeResult<()> {
    if !TOOLS.contains(&tool.as_str()) {
        return Err(IdeError::invalid(format!("not a BSP config generator: {tool}")));
    }
    if !is_container_name(&container) {
        return Err(IdeError::invalid(format!("not an Xcode workspace or project: {container}")));
    }
    let project = host.project(window)?;
    let root = project.root.clone();
    super::blocking(move || {
        let search = ide_core::tool_path::search_path_in(&root);
        let exe = ide_core::tool_path::find_command(&tool, &search, &root)
            .ok_or_else(|| IdeError::unavailable(format!("{tool} is not installed")))?;
        let mut cmd = Command::new(exe);
        ide_core::process::prepare(&mut cmd)
            .args(tool_args(&tool, &container))
            .current_dir(&root)
            .env("PATH", &search)
            .stdin(Stdio::null());
        let out = cmd.output().map_err(|e| IdeError::unavailable(format!("{tool}: {e}")))?;
        if out.status.success() {
            return Ok(());
        }
        let stderr = String::from_utf8_lossy(&out.stderr);
        let stdout = String::from_utf8_lossy(&out.stdout);
        let message = if stderr.trim().is_empty() { stdout } else { stderr };
        Err(IdeError::unavailable(format!("{tool} failed: {}", message.trim())))
    })
    .await?;
    for server in project.lsp.servers().into_iter().filter(|s| s.name == "sourcekit-lsp") {
        project.lsp.restart(server.id).await?;
    }
    Ok(())
}

ide_command::domain!(xcode_bsp: xcode_bsp_setup, xcode_bsp_generate);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_the_workspace_and_skips_configured_roots() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert_eq!(unconfigured_container(root), None);
        std::fs::create_dir(root.join("App.xcodeproj")).unwrap();
        assert_eq!(unconfigured_container(root).as_deref(), Some("App.xcodeproj"));
        std::fs::create_dir(root.join("App.xcworkspace")).unwrap();
        assert_eq!(unconfigured_container(root).as_deref(), Some("App.xcworkspace"));
        std::fs::create_dir(root.join(".bsp")).unwrap();
        assert_eq!(unconfigured_container(root), None);
        std::fs::remove_dir(root.join(".bsp")).unwrap();
        std::fs::write(root.join("buildServer.json"), "{}").unwrap();
        assert_eq!(unconfigured_container(root), None);
    }

    #[test]
    fn passes_the_container_to_xcode_build_server() {
        assert_eq!(tool_args("xcode-build-server", "A.xcworkspace"), ["config", "-workspace", "A.xcworkspace"]);
        assert_eq!(tool_args("xcode-build-server", "A.xcodeproj"), ["config", "-project", "A.xcodeproj"]);
        assert_eq!(tool_args("sourcekit-xcode-bsp", "A.xcodeproj"), ["init"]);
    }

    #[test]
    fn accepts_only_bundle_names_in_the_root() {
        assert!(is_container_name("App.xcworkspace") && is_container_name("App.xcodeproj"));
        for bad in ["../App.xcodeproj", "sub/App.xcodeproj", "-scheme.xcodeproj", "App.swift", ".hidden.xcodeproj"] {
            assert!(!is_container_name(bad), "{bad}");
        }
    }
}
