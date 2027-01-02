//! `openidea mcp serve`: runs [`ide_host::mcp::serve`] in a process of its own, before Tauri
//! starts, until a signal stops it, or the program that started it has closed its stdin and no
//! client is left.

use crate::AppDirs;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_host::Host;
use ide_host::mcp::Progress;
use ide_host::plugins::{PluginEvent, PluginHost};
use ide_workspace::SettingsStore;
use std::io::{IsTerminal, Write};
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

/// The command a stdio bridge starts when no OpenIDEA runs, or which setting keeps it from
/// serving. The process gets a session of its own: other clients use it too, and Ctrl+C in the
/// terminal of the one that started it must not reach it.
pub fn command(identifier: &str) -> Result<Command, String> {
    let settings = SettingsStore::load(&ide_host::data_dirs::config_dir(identifier)?, None);
    settings.reload_checked().map_err(|e| e.message)?;
    if let Some(reason) = ide_host::mcp::cannot_serve(&settings.effective().mcp_server) {
        return Err(format!("OpenIDEA is not running, and it cannot serve without a window: {reason}"));
    }
    #[cfg(windows)]
    keep_standard_handles();
    Ok(command_of(&crate::cli::executable()?))
}

/// A child process gets every inheritable handle. The pipes of the client that started this
/// bridge would stay open in the server, and the client would wait for them to close.
#[cfg(windows)]
fn keep_standard_handles() {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};
    for handle in
        [std::io::stdin().as_raw_handle(), std::io::stdout().as_raw_handle(), std::io::stderr().as_raw_handle()]
    {
        // SAFETY: a standard handle of this process, open for as long as it runs; the call only
        // clears a flag of it, and refuses a handle that is not valid.
        unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
    }
}

fn command_of(exe: &Path) -> Command {
    let mut command = Command::new(exe);
    command.args([crate::cli::CLI_FLAG, "mcp", "serve"]);
    if let Some(home) = dirs::home_dir() {
        command.current_dir(home);
    }
    // They belong to the session of the client that starts it.
    for name in [ide_mcp::SESSION_NONCE_ENV, ide_mcp::SWARM_PORT_ENV, ide_mcp::SWARM_TOKEN_ENV] {
        command.env_remove(name);
    }
    ide_core::process::prepare(&mut command);
    ide_core::process::own_session(&mut command);
    command
}

pub fn run(identifier: &str) -> Result<(), String> {
    crate::logging::init_file_only(identifier);
    ide_core::process::raise_open_file_limit();
    let refresh_shell_path = ide_host::shell_env::inherit_login_shell_path(identifier);
    let dirs = AppDirs::resolve(identifier)?;
    ide_dap::adapter::set_tools_root(ide_tools::tools_dir(&dirs.local_data));
    ide_sdk::java::add_jdk_root(&ide_tools::jdk::jdks_dir(&dirs.local_data));
    if let Some(refresh) = refresh_shell_path {
        refresh();
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("cannot start the MCP server: {e}"))?;
    let (caller_gone, stop) = (CancellationToken::new(), CancellationToken::new());
    follow_stdin(caller_gone.clone());
    runtime.spawn(follow_signals(stop.clone()));
    let build = || build(identifier, &dirs, runtime.handle());
    let served = runtime.block_on(ide_host::mcp::serve(&dirs.config, &dirs.data, caller_gone, stop, report, build));
    ide_db::stop_external_tunnels_on_exit();
    // A tool call that does not return must not keep the process.
    runtime.shutdown_background();
    crate::logging::flush_before_exit();
    served.map_err(|e| e.message)
}

/// Tells the terminal, or a caller that reads it. One that closed its end is no reason to stop.
fn report(progress: Progress) {
    let _ = match progress {
        Progress::Serving(address) => writeln!(std::io::stdout(), "MCP server on http://{address}/mcp"),
        Progress::Waiting => writeln!(
            std::io::stderr(),
            "openidea: another OpenIDEA runs an MCP server; this one starts when that one stops"
        ),
    };
}

/// Cancels `caller_gone` at the end of stdin: the program that started this process holds the
/// other end, which closes with it however it ends. A terminal is left alone, since reading it
/// would stop a process in the background (`openidea mcp serve &`).
fn follow_stdin(caller_gone: CancellationToken) {
    if std::io::stdin().is_terminal() {
        return;
    }
    std::thread::spawn(move || {
        // An error ends it just as the end of the input does.
        let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
        caller_gone.cancel();
    });
}

/// Cancels `stop` on Ctrl+C, when the terminal closes and when the process is asked to end.
/// Another Ctrl+C then ends it at once, whatever still holds the shutdown up.
async fn follow_signals(stop: CancellationToken) {
    if let Err(error) = signalled().await {
        tracing::warn!(%error, "MCP server: cannot listen for signals");
        return;
    }
    stop.cancel();
    // One key press can arrive twice, passed on by the program that started this process.
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    if tokio::signal::ctrl_c().await.is_ok() {
        std::process::exit(1);
    }
}

#[cfg(unix)]
async fn signalled() -> std::io::Result<()> {
    use tokio::signal::unix::{SignalKind, signal};
    let (mut terminate, mut hangup) = (signal(SignalKind::terminate())?, signal(SignalKind::hangup())?);
    tokio::select! {
        interrupted = tokio::signal::ctrl_c() => interrupted,
        _ = terminate.recv() => Ok(()),
        _ = hangup.recv() => Ok(()),
    }
}

#[cfg(windows)]
async fn signalled() -> std::io::Result<()> {
    use tokio::signal::windows::{ctrl_c, ctrl_close, ctrl_shutdown};
    let (mut interrupt, mut close, mut shutdown) = (ctrl_c()?, ctrl_close()?, ctrl_shutdown()?);
    tokio::select! {
        _ = interrupt.recv() => {}
        _ = close.recv() => {}
        _ = shutdown.recv() => {}
    }
    Ok(())
}

/// The desktop's host without its windows. Called when no other OpenIDEA's server runs.
fn build(
    identifier: &str,
    dirs: &AppDirs,
    runtime: &tokio::runtime::Handle,
) -> IdeResult<(Arc<Host>, Arc<PluginHost>)> {
    // The tools on this process's `PATH` are in the directory it started with.
    if ide_host::data_dirs::startup_local_data_dir(identifier).map_err(IdeError::invalid)? != dirs.local_data {
        return Err(IdeError::unavailable(
            "OpenIDEA's caches have another directory now: start `openidea mcp serve` again",
        ));
    }
    // As at the desktop's start: once the new directory has an index, the move would skip the old one.
    ide_host::data_dirs::apply_custom_migration(identifier, &dirs.local_data);
    let host = crate::headless_host(dirs, runtime)?
        .with_local_desktop()
        .with_local_database_tunnels()
        .with_subversion(false)
        .with_vcs_provider(ide_host::ops::vcs::p4::provider())
        .shared();
    let projects = Arc::downgrade(&host);
    let sink = move |_: Option<&str>, event: PluginEvent| {
        if matches!(event, PluginEvent::LanguagesChanged)
            && let Some(projects) = projects.upgrade()
        {
            projects.plugin_languages_changed();
        }
    };
    let plugins =
        ide_host::plugins::construct(crate::commands::plugin::host_config(&dirs.data, &host, Arc::new(sink)))?;
    Ok((host, plugins))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bridge_starts_mcp_serve_without_the_secrets_of_its_session() {
        let command = command_of(Path::new("/opt/openidea"));
        assert_eq!(command.get_program(), "/opt/openidea");
        assert_eq!(command.get_args().collect::<Vec<_>>(), ["--cli", "mcp", "serve"]);
        for name in ["OPENIDEA_MCP_NONCE", "OPENIDEA_SWARM_MCP_PORT", "OPENIDEA_SWARM_MCP_TOKEN"] {
            assert!(command.get_envs().any(|(key, value)| key == name && value.is_none()), "{name}");
        }
    }
}
