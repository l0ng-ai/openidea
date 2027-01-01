use super::{Channel, Emit};
use crate::Host;
use ide_command::command;
use ide_core::{IdeResult, IpcBytes, TerminalId};
use ide_terminal::{
    TerminalAttach, TerminalCompletionRequest, TerminalInfo, TerminalOptions, TerminalSessionInfo, TerminalSuggestion,
};

mod agents;
mod images;

pub use agents::TerminalAgent;

const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;

#[command(trust = always)]
pub async fn term_store_image(host: &Host, id: TerminalId, data: IpcBytes, mime: String) -> IdeResult<String> {
    if data.len() > MAX_IMAGE_BYTES {
        return Err(ide_core::IdeError::invalid("image is too large to paste (limit 20 MB)"));
    }
    if !host.terminals.contains(id) {
        return Err(ide_core::IdeError::invalid("terminal session not found"));
    }
    let data_dir = host.data_dir.clone();
    host.blocking(move || images::store(&data_dir, &data, &mime)).await
}

/// Async to stay off the main thread: forking the IDE (its whole address space)
/// to start the shell takes tens of milliseconds, a frozen UI if run there.
#[command(trust = always)]
pub async fn term_spawn(
    host: &Host,
    window: &str,
    mut options: TerminalOptions,
    on_output: Channel<String>,
) -> IdeResult<TerminalInfo> {
    apply_output_rate(host, window);
    let project = host.project(window).ok().filter(|p| p.is_trusted());
    if project.is_none() {
        // Project terminal settings can otherwise start a command as soon as a tab restores.
        let global = host.global_settings.effective().terminal;
        options.shell = None;
        options.args.clear();
        options.env = global.env;
    }
    let (shell, args) = ide_terminal::resolve_shell(options.shell.as_deref(), &options.args);
    options.shell = Some(shell.clone());
    options.args = args;
    let (options, activation) = if let Some(project) = project {
        let tools = ide_tools::tools_dir(&host.local_data_dir);
        host.blocking(move || {
            let settings = project.settings.effective();
            if options.use_project_sdks {
                ide_sdk::apply::apply_terminal_sdks(
                    &project.root,
                    &options.cwd,
                    &tools,
                    &settings,
                    &shell,
                    &mut options.env,
                );
            }
            // Generate activation for the same shell the PTY starts.
            let activation = ide_sdk::apply::terminal_activation(&project.root, &settings, &shell);
            Ok((options, activation))
        })
        .await?
    } else {
        (options, None)
    };
    let mut options = options;
    options.env.extend(host.claude_ide.terminal_env(host.owner_window(window)));
    let info = host.terminals.spawn_shell(
        options,
        activation.as_deref(),
        (host.terminal_key(window), host.owner_window(window).to_owned()),
        host.window_sink(window),
        Box::new(move |chunk| {
            let _ = on_output.send(chunk);
        }),
    )?;
    announce_terminal(host, window, &info);
    Ok(info)
}

/// Tells the project's other windows about a terminal `window` opened, so they show it too.
fn announce_terminal(host: &Host, window: &str, info: &TerminalInfo) {
    if let Ok(project) = host.project(window) {
        project.views.emit_except(
            host.owner_window(window),
            ide_core::IdeEvent::TerminalOpened { terminal: info.id, title: info.title.clone() },
        );
    }
}

/// Settings › Tools › Terminal › Max FPS also paces the terminal and Run console output
/// pumps (#5897): applied from the window's effective settings when a session starts and
/// when the setting changes. The rate is process-wide; the last window to apply it wins.
pub(crate) fn apply_output_rate(host: &Host, window: &str) {
    let terminal = match host.project(window) {
        Ok(project) => project.settings.effective().terminal,
        Err(_) => host.global_settings.effective().terminal,
    };
    ide_core::output_rate::set_max_fps(&terminal.max_fps);
}

/// Tools › Start SSH Session: a login shell on SSH configuration `id`, opened by the
/// built-in client with the configuration's saved password, key or agent. With `cwd` (Remote
/// Host › Start SSH Session in Directory) the shell starts in that remote folder.
pub async fn spawn_ssh(
    host: &Host,
    window: &str,
    id: &str,
    cwd: Option<&str>,
    cols: u16,
    rows: u16,
    on_output: Emit<String>,
) -> IdeResult<TerminalInfo> {
    let config = host.ssh.config(id)?;
    if config.host.trim().is_empty() {
        return Err(ide_core::IdeError::invalid(format!("SSH configuration {} has no host", config.name)));
    }
    let size = (if cols == 0 { 80 } else { cols }, if rows == 0 { 24 } else { rows });
    let session = host.ssh.session(id).await?;
    let (feed, output) = ide_terminal::feed();
    let out = feed.clone();
    let process = session
        .spawn(
            &ssh_shell_command(session_dir(cwd, &config)),
            Some(size),
            Box::new(move |chunk| match chunk {
                ide_ssh::Output::Stdout(data) | ide_ssh::Output::Stderr(data) => out.output(data),
            }),
        )
        .await?;
    let exit = process.exit_status();
    let (input, mut inputs) = tokio::sync::mpsc::unbounded_channel();
    host.runtime.spawn(async move {
        let p = process;
        while let Some(op) = inputs.recv().await {
            let result = match op {
                SshInput::Data(data) => p.write(&data).await,
                SshInput::Resize(cols, rows) => p.resize(cols, rows).await,
                SshInput::Close => {
                    p.close().await;
                    break;
                }
            };
            if let Err(e) = result {
                tracing::debug!("ssh terminal: {e}");
            }
        }
    });
    host.runtime.spawn(async move {
        let code = exit.await;
        feed.exited(code.and_then(|c| i32::try_from(c).ok()));
    });
    let title = if config.name.trim().is_empty() { config.label() } else { config.name.clone() };
    let info = host.terminals.attach(
        title,
        size,
        Box::new(SshTerminal(input)),
        output,
        (host.terminal_key(window), host.owner_window(window).to_owned()),
        host.window_sink(window),
        Box::new(move |chunk| on_output(chunk)),
    )?;
    announce_terminal(host, window, &info);
    Ok(info)
}

/// The exec command of an SSH terminal: empty for the account's shell, or a `cd` into `cwd` that
/// then replaces itself with the login shell. A `cd` that fails prints its error and leaves the
/// shell in the home folder.
/// An explicit folder (Start SSH Session in Directory) wins over the configuration's start directory.
fn session_dir<'a>(cwd: Option<&'a str>, config: &'a ide_core::remote_settings::SshConfiguration) -> Option<&'a str> {
    cwd.filter(|d| !d.trim().is_empty()).or(Some(config.start_directory.as_str()))
}

fn ssh_shell_command(cwd: Option<&str>) -> String {
    match cwd.map(str::trim).filter(|d| !d.is_empty()) {
        None => String::new(),
        Some(dir) => format!("cd -- {}; exec \"${{SHELL:-/bin/sh}}\" -l", ide_ssh::shell::tilde_quote(dir)),
    }
}

enum SshInput {
    Data(Vec<u8>),
    Resize(u16, u16),
    Close,
}

/// Input of an SSH shell, sent in order by one task.
struct SshTerminal(tokio::sync::mpsc::UnboundedSender<SshInput>);

impl ide_terminal::TerminalChannel for SshTerminal {
    fn write(&self, data: &[u8]) -> IdeResult<()> {
        self.0.send(SshInput::Data(data.to_vec())).map_err(|_| ide_core::IdeError::invalid("the SSH session has ended"))
    }

    fn resize(&self, cols: u16, rows: u16) -> IdeResult<()> {
        let _ = self.0.send(SshInput::Resize(cols, rows));
        Ok(())
    }

    fn close(&self) {
        let _ = self.0.send(SshInput::Close);
    }
}

#[command(trust = always)]
pub fn term_write(host: &Host, id: TerminalId, data: String) -> IdeResult<()> {
    host.terminals.write(id, &data)
}

#[command(trust = always)]
pub fn term_resize(host: &Host, id: TerminalId, cols: u16, rows: u16) -> IdeResult<()> {
    host.terminals.resize(id, cols, rows)
}

#[command(trust = always)]
pub fn term_kill(host: &Host, id: TerminalId) -> IdeResult<()> {
    host.terminals.kill(id)
}

/// This window stops showing terminal `id` because it leaves the project: the terminal ends
/// unless the project stays open in another window, which can still show it. The window may
/// already show another project (or none) when it says so.
#[command(trust = always)]
pub fn term_release(host: &Host, window: &str, id: TerminalId) -> IdeResult<()> {
    let owner = host.owner_window(window);
    let shared = host.terminals.key_of(id).is_some_and(|key| {
        host.projects().iter().any(|p| p.views.key() == key && p.views.windows().iter().any(|w| w != owner))
    });
    if shared {
        host.terminals.drop_viewer_of(id, owner);
        Ok(())
    } else {
        host.terminals.kill(id)
    }
}

/// Live terminal sessions of this window's project (all its windows'), for reattaching after a
/// reconnect and for showing those another window opened.
#[command(trust = always)]
pub async fn term_list(host: &Host, window: &str) -> Vec<TerminalSessionInfo> {
    host.terminals.list_key(&host.terminal_key(window), host.owner_window(window))
}

/// Reattaches to an existing terminal session `id`, returning its buffered output
/// and streaming subsequent chunks to `on_output`.
#[command(trust = always)]
pub async fn term_attach(
    host: &Host,
    window: &str,
    id: TerminalId,
    cols: u16,
    rows: u16,
    on_output: Channel<String>,
) -> IdeResult<TerminalAttach> {
    host.terminals.reattach(
        id,
        &host.terminal_key(window),
        host.owner_window(window),
        cols,
        rows,
        host.window_sink(window),
        Box::new(move |chunk| {
            let _ = on_output.send(chunk);
        }),
    )
}

/// Whether the session is running a command (closing its tab asks first). A
/// `tcgetpgrp` or one process snapshot: async only to stay off the main thread.
#[command(trust = always)]
pub async fn term_is_busy(host: &Host, id: TerminalId) -> IdeResult<bool> {
    host.terminals.is_busy(id)
}

/// The agent CLIs (`claude`, `codex`, …) reading input in this window's terminals right now.
#[command(trust = always)]
pub async fn term_agents(host: &Host, window: &str) -> IdeResult<Vec<TerminalAgent>> {
    let processes = host.blocking(agents::processes).await?;
    Ok(agents::running(&host.terminals, &host.terminal_key(window), &processes))
}

/// What continues the word being typed at a prompt: programs on the shell's `PATH` or paths, and
/// in fish what its own completions offer. Those run programs such as `git` in the folder while
/// the user types, so not in Restricted Mode.
#[command(trust = always)]
pub async fn term_completions(
    host: &Host,
    window: &str,
    request: TerminalCompletionRequest,
) -> IdeResult<Vec<TerminalSuggestion>> {
    let restricted = host.project(window).is_ok_and(|p| !p.is_trusted());
    let fish = request.fish.as_ref().filter(|_| !restricted).and_then(|f| host.terminals.fish_program(f.terminal));
    host.blocking(move || Ok(ide_terminal::complete(&request, fish.as_deref()))).await
}

/// The newest commands of a shell's history that start with `line`; `source` is what its integration reported.
#[command(trust = always)]
pub async fn term_history(host: &Host, source: String, line: String) -> IdeResult<Vec<String>> {
    host.blocking(move || Ok(ide_terminal::history(&source, &line))).await
}

/// Shell used when Settings › Terminal › Shell path is empty.
#[command(trust = always)]
pub fn term_default_shell() -> String {
    ide_terminal::default_shell_path()
}

/// Installed shells for the Terminal's "New Predefined Session" menu.
#[command(trust = always)]
pub async fn term_available_shells() -> Vec<String> {
    super::blocking_value(ide_terminal::available_shells).await.unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostConfig;
    use ide_core::error::ErrorKind;

    #[tokio::test]
    async fn image_size_limit_is_checked_before_storage() {
        let root = tempfile::tempdir().unwrap();
        let host = Host::new(HostConfig::for_test(root.path()));
        let id = TerminalId::next();
        let error =
            term_store_image(&host, id, vec![0; MAX_IMAGE_BYTES + 1].into(), "image/png".into()).await.unwrap_err();
        assert_eq!(error.kind, ErrorKind::InvalidInput);
        assert_eq!(error.message, "image is too large to paste (limit 20 MB)");
        let error = term_store_image(&host, id, vec![0; MAX_IMAGE_BYTES].into(), "image/png".into()).await.unwrap_err();
        assert_eq!(error.message, "terminal session not found");
        assert!(!host.data_dir.join("terminal-images").exists());
    }

    #[test]
    fn an_ssh_session_starts_in_the_chosen_folder_then_the_configured_one() {
        let config = ide_core::remote_settings::SshConfiguration {
            start_directory: "/var/www/app".into(),
            ..Default::default()
        };
        assert_eq!(ssh_shell_command(session_dir(None, &config)), "cd -- /var/www/app; exec \"${SHELL:-/bin/sh}\" -l");
        assert_eq!(session_dir(Some("/srv/other"), &config), Some("/srv/other"));
        assert_eq!(session_dir(Some(" "), &config), Some("/var/www/app"));
        // No start directory: the login shell in the home directory, as before.
        assert_eq!(ssh_shell_command(session_dir(None, &Default::default())), "");
    }
}

ide_command::domain!(
    term:
    term_agents,
    term_attach,
    term_available_shells,
    term_completions,
    term_history,
    term_default_shell,
    term_is_busy,
    term_kill,
    term_list,
    term_release,
    term_resize,
    term_spawn,
    term_store_image,
    term_write,
);
