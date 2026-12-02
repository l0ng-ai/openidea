//! Dev Container MCP tools: `devcontainer_status` (read-only limits, live `docker stats`
//! usage, `hostRequirements` and OOM state) and `devcontainer_up` (checks `hostRequirements`
//! against this machine and the Docker VM before starting the container).

use crate::mcp::tool::{Call, Output, Param, ParamType, Tool};
use crate::ops::devcontainer::{apply_saved_override, check_requirements, inspect_status};
use ide_core::{IdeError, IdeResult};
use ide_docker::DockerEndpoint;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

const UP_TIMEOUT: Duration = Duration::from_secs(30 * 60);

pub fn tools() -> Vec<Tool> {
    vec![devcontainer_status(), devcontainer_up()]
}

fn resolve_config(call: &Call) -> IdeResult<String> {
    let Some(raw) = call.opt_str("config")? else { return Ok(String::new()) };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let resolved = call.resolve_inside(trimmed)?;
    Ok(resolved.to_string_lossy().into_owned())
}

fn devcontainer_cli(local_data_dir: &Path) -> IdeResult<PathBuf> {
    ide_tools::Tools::new(local_data_dir)
        .info("devcontainer", &[])
        .ok()
        .and_then(|t| t.path)
        .map(ide_core::IpcPath::into_path_buf)
        .ok_or_else(|| {
            IdeError::unavailable(
                "The Dev Containers CLI is not installed. Install it in Settings › Languages & Frameworks › Language Servers.",
            )
        })
}

fn devcontainer_status() -> Tool {
    Tool::new(
        "devcontainer_status",
        "Inspects the project's dev container (read-only): returns effective CPU and memory limits, configured limits from `devcontainer.json` (`runArgs`) or Compose (`deploy.resources.limits`), any active per-machine IDE local override, live usage (`docker stats`), OOM exit status (`OOMKilled` / exit 137) in plain words with the configuring file path, and `hostRequirements` compared against this machine and the Docker VM.",
        |call| async move {
            let config = resolve_config(&call)?;
            let root = call.root().to_path_buf();
            let local_data = call.host().local_data_dir.clone();
            let status = call
                .host()
                .blocking(move || inspect_status(&local_data, &DockerEndpoint::Default, &root, &config, None))
                .await?;
            Output::json(status)
        },
    )
    .param(Param::optional(
        "config",
        ParamType::String,
        "Project-relative path to `devcontainer.json` (defaults to `.devcontainer/devcontainer.json` or `.devcontainer.json`).",
    ))
}

fn devcontainer_up() -> Tool {
    Tool::new(
        "devcontainer_up",
        "Checks `hostRequirements` (`cpus`, `memory`, `storage`) in `devcontainer.json` against this machine and the Docker VM, warns before building when they fall short, runs `devcontainer up` to build or start the project's dev container, and re-applies any saved per-machine IDE resource limit overrides. Never rewrites `devcontainer.json` or Compose files.",
        |call| async move {
            let config = resolve_config(&call)?;
            let ignore_host_requirements = call.flag("ignoreHostRequirements", false)?;
            let root = call.root().to_path_buf();

            let has_config = if config.is_empty() {
                ide_workspace::devcontainer::find(&root).is_some()
            } else {
                Path::new(&config).is_file()
            };
            if !has_config {
                return Err(IdeError::not_found(format!("{} has no devcontainer.json", root.display())));
            }

            let check = {
                let root = root.clone();
                let config = config.clone();
                call.host()
                    .blocking(move || check_requirements(&root, &config, &DockerEndpoint::Default))
                    .await?
            };
            let mut warnings: Vec<String> = check.shortfalls.iter().map(|s| s.message.clone()).collect();
            if !check.met && !ignore_host_requirements {
                return Output::json(json!({
                    "started": false,
                    "warnings": warnings,
                    "hostRequirements": check,
                    "message": "Dev container host requirements are not met. Pass `ignoreHostRequirements: true` to build and start anyway.",
                }));
            }

            let detail = if warnings.is_empty() {
                Some(format!("Build or start dev container for {}", root.display()))
            } else {
                Some(format!("Build or start dev container for {} despite unmet host requirements:\n{}", root.display(), warnings.join("\n")))
            };
            call.confirm("Start Dev Container", detail).await?;

            let docker = ide_docker::docker_executable()
                .ok_or_else(|| IdeError::unavailable("Docker is not installed"))?;
            let is_local = call
                .host()
                .blocking(|| ide_docker::endpoint_is_local(&DockerEndpoint::Default))
                .await?;
            if !is_local {
                return Err(IdeError::unavailable(
                    "The Docker daemon of the current context is not on this machine; dev containers need a local one.",
                ));
            }
            let local_data = call.host().local_data_dir.clone();
            let cli = call.host().blocking(move || devcontainer_cli(&local_data)).await?;

            let mut cmd = tokio::process::Command::new(&cli);
            ide_core::process::prepare(cmd.as_std_mut());
            cmd.arg("up").arg("--workspace-folder").arg(&root);
            if !config.is_empty() {
                cmd.arg("--config").arg(&config);
            }
            cmd.arg("--docker-path")
                .arg(&docker)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            let child = cmd
                .spawn()
                .map_err(|e| IdeError::unavailable(format!("cannot start devcontainer: {e}")))?;
            let output = tokio::select! {
                _ = call.cancel.cancelled() => return Err(IdeError::cancelled()),
                res = tokio::time::timeout(UP_TIMEOUT, child.wait_with_output()) => {
                    res.map_err(|_| IdeError::unavailable("devcontainer up did not finish in time"))?
                        .map_err(|e| IdeError::unavailable(format!("devcontainer up failed: {e}")))?
                }
            };
            let parsed = ide_remote::devcontainer::parse_up(&String::from_utf8_lossy(&output.stdout));
            if !output.status.success() {
                let err = parsed.err().unwrap_or_else(|| {
                    IdeError::unavailable(format!("devcontainer up exited with {}", output.status))
                });
                let stderr = String::from_utf8_lossy(&output.stderr);
                let tail: Vec<&str> = stderr.lines().rev().take(20).collect();
                let tail = tail.into_iter().rev().collect::<Vec<_>>().join("\n");
                return Err(if tail.is_empty() {
                    err
                } else {
                    IdeError::unavailable(format!("{}\n{tail}", err.message))
                });
            }
            let up = parsed?;
            {
                let local_data = call.host().local_data_dir.clone();
                let root = root.clone();
                let config = config.clone();
                let cid = up.container.clone();
                if let Err(error) = call
                    .host()
                    .blocking(move || {
                        apply_saved_override(&local_data, &DockerEndpoint::Default, &root, &config, &cid)
                    })
                    .await
                {
                    tracing::warn!(%error, container = %up.container, "failed to re-apply saved dev container resource limits after devcontainer up");
                    warnings.push(format!("Could not re-apply saved resource limits: {}", error.message));
                }
            }
            let status = {
                let local_data = call.host().local_data_dir.clone();
                let root = root.clone();
                let config = config.clone();
                let cid = up.container.clone();
                call.host()
                    .blocking(move || inspect_status(&local_data, &DockerEndpoint::Default, &root, &config, Some(&cid)))
                    .await
                    .ok()
            };
            Output::json(json!({
                "started": true,
                "containerId": up.container,
                "remoteUser": up.user,
                "remoteWorkspaceFolder": up.folder,
                "warnings": warnings,
                "hostRequirements": check,
                "limits": status.as_ref().map(|s| &s.limits),
                "configuredLimits": status.as_ref().and_then(|s| s.configured_limits.as_ref()),
                "localOverride": status.as_ref().and_then(|s| s.local_override.as_ref()),
                "usage": status.as_ref().and_then(|s| s.usage.as_ref()),
            }))
        },
    )
    .write()
    .param(Param::optional(
        "config",
        ParamType::String,
        "Project-relative path to `devcontainer.json` (defaults to `.devcontainer/devcontainer.json` or `.devcontainer.json`).",
    ))
    .param(Param::optional(
        "ignoreHostRequirements",
        ParamType::Boolean,
        "Build and start even when `hostRequirements` exceed this machine or the Docker VM (default `false`).",
    ))
}
