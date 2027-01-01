//! Run with Profiler: launch plans and profiles.

use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult, RequestId, RunId};
use ide_host::ops::blocking;
use ide_host::ops::coverage::KEEP_RUNS;
use ide_profiler::dotnet_diag::{DotnetCounters, DotnetTarget, GcHeap};
use ide_profiler::{Profile, ProfileMode, ProfilePrepared, ProfileSpec};
use ide_run::{RunConfig, RunInfo};
use std::path::PathBuf;
use tauri::ipc::Channel;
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

/// The IDE-installed `name` or one on `PATH`; a missing one is offered for install.
async fn registry_tool(state: &AppState, name: &'static str) -> IdeResult<PathBuf> {
    let data = state.host.local_data_dir.clone();
    blocking(move || {
        ide_tools::Tools::new(&data)
            .info(name, &[])?
            .path
            .map(ide_core::IpcPath::into_path_buf)
            .ok_or_else(|| IdeError::missing_tool(name))
    })
    .await
}

/// The process of `target` the .NET program runs in or under: a local run's process, or the
/// program a debug session launched.
fn target_root(state: &AppState, target: DotnetTarget) -> IdeResult<u32> {
    let exited = || IdeError::invalid("The process has exited.");
    match target {
        DotnetTarget::Run { run } => {
            if state.host.remote.runs.contains(run) {
                return Err(IdeError::invalid(".NET counters and heap snapshots run on this machine only."));
            }
            local_pid(false, &state.host.processes.list(), run).ok_or_else(exited)
        }
        DotnetTarget::Debug { session } => state.host.debugger.debuggee_pid(session)?.ok_or_else(exited),
    }
}

/// Where the counters sessions or heap snapshots (`kind`) of the project go, one folder each.
fn output_root(state: &AppState, window: &Window, kind: &str) -> IdeResult<PathBuf> {
    Ok(state.project(window.label())?.cache_dir.join(kind))
}

/// Streams the System.Runtime counters of `target`'s .NET program to `on_update` until the
/// program exits or request `request` is cancelled; `dotnet-counters` then stops.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn dotnet_counters(
    window: Window,
    state: State<'_, AppState>,
    request: RequestId,
    target: DotnetTarget,
    on_update: Channel<DotnetCounters>,
) -> IdeResult<()> {
    let counters = registry_tool(&state, DOTNET_COUNTERS).await?;
    let root = target_root(&state, target)?;
    // A debugger launched the program itself; a run may still be building it.
    let wait = matches!(target, DotnetTarget::Run { .. });
    let out = output_root(&state, &window, "dotnet-counters")?;
    let cancel = state.host.begin_project_request(window.label(), request);
    let result = blocking(move || {
        // The process first: a failed lookup leaves no empty folder behind.
        let pid = ide_profiler::dotnet_diag::find_process(&counters, root, wait, &cancel)?;
        let dir = ide_run::wrap::new_output_dir(&out, KEEP_RUNS)?;
        ide_profiler::dotnet_diag::monitor(&counters, pid, &dir, &cancel, |c| _ = on_update.send(c.clone()))
    })
    .await;
    state.host.end_request(request);
    result
}

/// Writes a `.gcdump` heap snapshot of `target`'s .NET program and reads its statistics.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn dotnet_gcdump(
    window: Window,
    state: State<'_, AppState>,
    request: RequestId,
    target: DotnetTarget,
) -> IdeResult<GcHeap> {
    let gcdump = registry_tool(&state, DOTNET_GCDUMP).await?;
    let root = target_root(&state, target)?;
    // A debugger launched the program itself; a run may still be building it.
    let wait = matches!(target, DotnetTarget::Run { .. });
    let out = output_root(&state, &window, "gcdumps")?;
    let cancel = state.host.begin_project_request(window.label(), request);
    let result = blocking(move || {
        let pid = ide_profiler::dotnet_diag::find_process(&gcdump, root, wait, &cancel)?;
        let dir = ide_run::wrap::new_output_dir(&out, KEEP_RUNS)?;
        ide_profiler::dotnet_diag::gcdump(&gcdump, pid, &dir, &cancel)
    })
    .await;
    state.host.end_request(request);
    result
}

const DOTNET_COUNTERS: &str = "dotnet-counters";
const DOTNET_GCDUMP: &str = "dotnet-gcdump";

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

/// Asks the JVMs of `run` that record into the JFR `spec`'s directory to write their recordings
/// now. Stop on Windows ends the process tree at once, before a JVM writes it on exit; elsewhere
/// Stop lets the JVM exit and this does nothing. Returns whether the recording was written.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn profiler_jfr_dump_before_stop(
    window: Window,
    state: State<'_, AppState>,
    run: RunId,
    spec: ProfileSpec,
) -> IdeResult<bool> {
    state.project(window.label())?;
    let ProfileSpec::Jfr { dir, .. } = spec else { return Ok(false) };
    let remote = state.host.remote.runs.contains(run);
    if local_pid(remote, &state.host.processes.list(), run).is_none() || !cfg!(windows) {
        return Ok(false);
    }
    blocking(move || {
        // Every process, not only the run's tree: a Gradle build's daemon forks its tasks' JVMs.
        // They are told apart by the profile's directory on their command line.
        let processes: Vec<ide_profiler::RunProcess> = ide_dap::attach::list_processes()?
            .into_iter()
            .map(|p| ide_profiler::RunProcess { pid: p.pid, exe: p.exe.into(), command_line: p.args })
            .collect();
        Ok(match ide_profiler::dump_jfr_before_stop(&processes, &dir) {
            Ok(_) => true,
            Err(e) => {
                tracing::info!("JFR recording of run {} not dumped before Stop: {e}", run.0);
                false
            }
        })
    })
    .await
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

ide_command::desktop_domain!(
    dotnet_counters,
    dotnet_gcdump,
    profiler_collect,
    profiler_gc_before_stop,
    profiler_jfr_dump_before_stop,
    profiler_prepare
);
