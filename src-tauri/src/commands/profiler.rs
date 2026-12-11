//! Run with Profiler: launch plans and profiles.

use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult, RunId};
use ide_host::ops::blocking;
use ide_host::ops::coverage::KEEP_RUNS;
use ide_profiler::{Profile, ProfileMode, ProfilePrepared, ProfileSpec};
use ide_run::{RunConfig, RunInfo};
use tauri::{State, Window};

/// How to run `config` under a profiler, or which profiler is missing.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn profiler_prepare(
    window: Window,
    state: State<'_, AppState>,
    config: RunConfig,
    mode: ProfileMode,
) -> IdeResult<ProfilePrepared> {
    let project = state.project(window.label())?;
    let (root, cache) = (project.root.clone(), project.cache_dir.join("profiles"));
    let python_profiler = project.settings.effective().languages.python.profiler;
    let dotnet = config.kind == "dotnet" && mode == ProfileMode::Cpu;
    let config = if dotnet { dotnet_config(&state, root.clone(), config).await? } else { config };
    blocking(move || {
        let out = ide_run::wrap::new_output_dir(&cache, KEEP_RUNS)?;
        Ok(ide_profiler::prepare(&root, &config, &out, mode, &python_profiler))
    })
    .await
}

/// A `.NET Project` configuration with its launch profile applied and, in `params`, the built
/// program (`targetPath`) and `dotnetTrace`: the IDE-installed dotnet-trace or one on `PATH`.
async fn dotnet_config(state: &AppState, root: std::path::PathBuf, config: RunConfig) -> IdeResult<RunConfig> {
    if config.extras.target.as_ref().is_some_and(|t| !t.is_empty()) {
        return Err(IdeError::invalid("Profiling a .NET project runs on this machine only, not on a run target."));
    }
    let data = state.host.local_data_dir.clone();
    let trace = blocking(move || {
        let info = ide_tools::Tools::new(&data).info(DOTNET_TRACE, &[])?;
        let path = info.path.ok_or_else(|| IdeError::missing_tool(DOTNET_TRACE))?;
        // An older dotnet-trace on PATH rejects the profiles the run asks for.
        if let Some(version) = info.version.filter(|v| !ide_profiler::dotnet_trace_supported(v)) {
            return Err(IdeError::unavailable(format!(
                "dotnet-trace {version} is older than {}, the first version Profile works with. Update it with `dotnet tool update --global dotnet-trace`.",
                ide_profiler::DOTNET_TRACE_MIN
            )));
        }
        Ok(path)
    })
    .await?;
    let resolve_root = root.clone();
    let mut config = blocking(move || ide_run::dotnet::resolve(&resolve_root, config)).await?;
    let target = ide_run::dotnet::target_path(&root, &config).await?;
    config.extras.params.insert("targetPath".into(), target);
    config.extras.params.insert("dotnetTrace".into(), trace.to_string_lossy().into_owned());
    Ok(config)
}

const DOTNET_TRACE: &str = "dotnet-trace";

/// Reads the profile a profiled run left behind.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn profiler_collect(spec: ProfileSpec) -> IdeResult<Profile> {
    blocking(move || ide_profiler::collect(&spec)).await
}

/// Runs a full garbage collection in the JVMs of a running local run, so a live-object profile
/// written when it stops holds only reachable objects. Returns how many JVMs collected; 0 for a
/// run that is gone, remote, or has no JVM with an attach listener.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn profiler_gc_before_stop(window: Window, state: State<'_, AppState>, run: RunId) -> IdeResult<u32> {
    state.project(window.label())?;
    let remote = state.host.remote.runs.contains(run);
    let Some(pid) = local_pid(remote, &state.host.processes.list(), run) else { return Ok(0) };
    gc_process_tree(pid).await
}

/// The pid of a live local run. A remote run's pid belongs to another machine; handed to the
/// local `jcmd` it would attach to whatever local JVM happens to have that number.
fn local_pid(remote: bool, local: &[RunInfo], run: RunId) -> Option<u32> {
    if remote {
        return None;
    }
    local.iter().find(|r| r.id == run && r.running).and_then(|r| r.pid)
}

#[cfg(unix)]
async fn gc_process_tree(pid: u32) -> IdeResult<u32> {
    let Ok(pid) = i32::try_from(pid) else { return Ok(0) };
    blocking(move || Ok(ide_profiler::gc_before_stop(&ide_core::process::process_tree(pid)))).await
}

#[cfg(not(unix))]
async fn gc_process_tree(_pid: u32) -> IdeResult<u32> {
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(id: u32, pid: Option<u32>, running: bool) -> RunInfo {
        RunInfo { id: RunId(id), config_id: String::new(), name: String::new(), pid, running, pty: false }
    }

    #[test]
    fn local_pid_finds_the_live_run() {
        let runs = [info(1, Some(100), true), info(2, Some(200), true)];
        assert_eq!(local_pid(false, &runs, RunId(2)), Some(200));
    }

    #[test]
    fn local_pid_ignores_exited_unknown_and_pidless_runs() {
        let runs = [info(1, Some(100), false), info(2, None, true)];
        assert_eq!(local_pid(false, &runs, RunId(1)), None);
        assert_eq!(local_pid(false, &runs, RunId(2)), None);
        assert_eq!(local_pid(false, &runs, RunId(3)), None);
    }

    #[test]
    fn local_pid_never_returns_a_remote_runs_pid() {
        let runs = [info(1, Some(100), true)];
        assert_eq!(local_pid(true, &runs, RunId(1)), None);
    }
}

ide_command::desktop_domain!(profiler_collect, profiler_gc_before_stop, profiler_prepare);
