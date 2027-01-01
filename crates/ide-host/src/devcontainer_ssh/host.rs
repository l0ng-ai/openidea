//! The host's side: this process lives as long as the SSH channel of the window that asked for it,
//! and everything it starts ends with it. Only a run of the Dev Containers CLI can outlive a killed
//! one, and keeps the project's lock until it is done.

use super::{INSTALL_TIMEOUT, Opened, Request, Step};
use crate::devcontainer::{self, exec_failure, probe, server_args, sh};
use crate::forward_socket::{ForwardSocket, closed};
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_docker::DockerEndpoint;
use ide_remote::container_tunnel::relay_args;
use ide_remote::devcontainer::{Target, UP_TIMEOUT, Up};
use ide_remote::server_install::{SERVER_BIN, install_script, platform, version_dir};
use std::fs::{File, TryLockError};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::process::Command;

/// Opens the container and serves it until the window is done with it.
pub(super) fn run(base: &Path, request: Request) -> IdeResult<()> {
    // One thread runs the backend and the relays: see `end_with_this_process`. Dropped, the runtime
    // waits for a start that was told to stop.
    tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(serve(base.to_owned(), request))
}

async fn serve(base: PathBuf, request: Request) -> IdeResult<()> {
    let gone = window_gone()?;
    tokio::pin!(gone);
    let stop = CancellationToken::new();
    let _stop = stop.clone().drop_guard();
    let (folder, config, replace) = (request.folder.clone(), request.config.clone(), request.replace);
    let opening = async {
        let home = base.clone();
        let (docker, up) = tokio::task::spawn_blocking(move || container(&home, &request, &stop))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))??;
        let bin = install(&docker, &up).await?;
        IdeResult::Ok((docker, up, bin))
    };
    let (docker, up, bin) = tokio::select! {
        opened = opening => opened?,
        () = &mut gone => return Ok(()),
    };
    let socket = ForwardSocket::bind(&base)?;
    Step::Opened(Opened {
        up: up.clone(),
        ports: devcontainer::forward_ports(&folder, &config),
        socket: socket.path().to_string_lossy().into_owned(),
    })
    .print()?;
    let mut backend = Command::new(&docker);
    backend.args(server_args(&up, &bin, replace)).kill_on_drop(true);
    let mut backend = end_with_this_process(&mut backend).spawn()?;
    // From here on only the backend speaks on the channel.
    let nowhere = File::options().read(true).write(true).open("/dev/null")?;
    rustix::stdio::dup2_stdin(&nowhere)
        .and_then(|()| rustix::stdio::dup2_stdout(&nowhere))
        .and_then(|()| rustix::stdio::dup2_stderr(&nowhere))
        .map_err(std::io::Error::from)?;
    let forwards = socket.serve(|host, port| {
        let mut relay = Command::new(&docker);
        relay.args(relay_args(&up, &bin)).args([host, &port.to_string()]);
        end_with_this_process(&mut relay);
        relay
    });
    tokio::select! {
        _ = backend.wait() => {}
        () = forwards => {}
        () = gone => {}
    }
    Ok(())
}

/// Resolves when the window closed its channel, the SSH connection ended, or this process is told to stop.
fn window_gone() -> IdeResult<impl Future<Output = ()>> {
    use tokio::signal::unix::{SignalKind, signal};
    let channel = std::io::stdout().as_fd().try_clone_to_owned()?;
    let (mut terminate, mut hangup, mut interrupt) =
        (signal(SignalKind::terminate())?, signal(SignalKind::hangup())?, signal(SignalKind::interrupt())?);
    Ok(async move {
        tokio::select! {
            () = closed(channel) => {}
            _ = terminate.recv() => {}
            _ = hangup.recv() => {}
            _ = interrupt.recv() => {}
        }
    })
}

/// Has `command` killed when this process is, however that happens.
fn end_with_this_process(command: &mut Command) -> &mut Command {
    // SAFETY: `prctl` is a plain system call, allowed between fork and exec.
    unsafe {
        command.pre_exec(|| Ok(rustix::process::set_parent_process_death_signal(Some(rustix::process::Signal::KILL))?))
    }
}

/// The engine, and the container of the project: the one the window was open in while it runs, else
/// the one the Dev Containers CLI starts.
fn container(base: &Path, request: &Request, stop: &CancellationToken) -> IdeResult<(PathBuf, Up)> {
    let (folder, config) = (request.folder.as_path(), request.config.as_str());
    check_trust(base, folder)?;
    let data = base.join("data");
    let settings = ide_workspace::SettingsStore::load(&base.join("config"), None).effective();
    ide_docker::start(&settings.docker);
    let (docker, local) = ide_docker::devcontainer_cli()?;
    if !local {
        return Err(IdeError::unavailable("Dev containers need a Docker daemon on the SSH host."));
    }
    if let Some(up) = &request.reattach {
        up.validate()?;
        match ide_docker::container_resource_inspect(&DockerEndpoint::Default, &up.container) {
            Ok(container) if container.oom.running => return Ok((docker, up.clone())),
            // Docker may only be busy: the window tries again, and no command of the project runs.
            Err(e) if e.kind != ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    let lock = ProjectLock::wait(&data, folder, stop)?;
    // Minutes may have passed. The CLI reads the configuration as it is now.
    check_trust(base, folder)?;
    let mut cli = devcontainer::cli(&data, settings.tool_downloads.clone())?;
    lock.hand_to(&mut cli);
    let log = &mut |line: &str| tracing::info!(target: "devcontainer", "{line}");
    let up = ide_remote::devcontainer::up(cli, &docker, &Target::relative(folder, config), &[], UP_TIMEOUT, log, stop)?;
    Ok((docker, up))
}

/// This host's own decision about the project, besides the desktop's: a recent project or a
/// reconnect comes here without the SSH window.
fn check_trust(base: &Path, folder: &Path) -> IdeResult<()> {
    let trust = crate::trust::TrustStore::load(&base.join("config"), &base.join("data"));
    if ide_core::canonicalize(folder)? == folder && trust.trusted(folder)? {
        return Ok(());
    }
    Err(IdeError::unavailable("Open and trust the project over SSH before reopening it in a container."))
}

/// Keeps two runs of the Dev Containers CLI for one project apart.
struct ProjectLock {
    path: PathBuf,
    file: File,
}

impl ProjectLock {
    fn wait(data: &Path, folder: &Path, stop: &CancellationToken) -> IdeResult<Self> {
        std::fs::create_dir_all(data)?;
        let key = blake3::hash(folder.as_os_str().as_encoded_bytes()).to_hex();
        let path = data.join(format!("devcontainer-{}.lock", &key[..16]));
        let id = |meta: std::io::Result<std::fs::Metadata>| meta.ok().map(|meta| (meta.dev(), meta.ino()));
        let since = Instant::now();
        while !stop.is_cancelled() {
            let file = File::options().create(true).truncate(false).write(true).open(&path)?;
            match file.try_lock() {
                Ok(()) if id(file.metadata()) == id(path.metadata()) => return Ok(Self { path, file }),
                // Its last holder removed it meanwhile.
                Ok(()) => continue,
                Err(TryLockError::Error(error)) => return Err(error.into()),
                Err(TryLockError::WouldBlock) if since.elapsed() >= UP_TIMEOUT => {
                    return Err(IdeError::unavailable("The dev container is still being started by another window."));
                }
                Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(200)),
            }
        }
        Err(IdeError::cancelled())
    }

    /// The CLI inherits the locked file: the lock lives until it ends, also when this process is killed.
    fn hand_to(&self, cli: &mut std::process::Command) {
        let fd = self.file.as_raw_fd();
        // SAFETY: a plain system call, allowed between fork and exec, on a file `self` keeps open.
        unsafe {
            cli.pre_exec(move || {
                Ok(rustix::io::fcntl_setfd(BorrowedFd::borrow_raw(fd), rustix::io::FdFlags::empty())?)
            });
        }
    }
}

impl Drop for ProjectLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Copies this very server into the container, unless it is there; returns its path.
async fn install(docker: &Path, up: &Up) -> IdeResult<String> {
    let version = env!("CARGO_PKG_VERSION");
    let probe = probe(docker, up, version).await?;
    let (os, arch) = platform(&probe.uname);
    if (os.as_str(), arch.as_str()) != (std::env::consts::OS, std::env::consts::ARCH) {
        let host = std::env::consts::ARCH;
        return Err(IdeError::unavailable(format!("The dev container runs {os} {arch}, but its host is {host}.")));
    }
    let exe = std::env::current_exe()?;
    let build = crate::daemon::build_id_of(&exe)?;
    if let Some(bin) = probe.installed.iter().find(|bin| bin.ends_with(&format!("/{build}/{SERVER_BIN}"))) {
        return Ok(bin.clone());
    }
    let version_dir = version_dir(&probe.home, version);
    let build_dir = format!("{version_dir}/{build}");
    let mut copy = sh(docker, up, &install_script(), &[&build_dir, &version_dir, &build], true);
    copy.stdin(Stdio::from(File::open(&exe)?));
    let out = tokio::time::timeout(INSTALL_TIMEOUT, copy.output())
        .await
        .map_err(|_| IdeError::unavailable(format!("installing {SERVER_BIN} in the dev container timed out")))?
        .map_err(|e| IdeError::unavailable(format!("cannot start docker: {e}")))?;
    if out.status.success() { Ok(format!("{build_dir}/{SERVER_BIN}")) } else { Err(exec_failure(&out)) }
}
