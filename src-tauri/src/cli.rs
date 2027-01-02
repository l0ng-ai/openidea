//! The `openidea` command: this executable in CLI mode (started by the bundle's
//! launcher script with [`CLI_FLAG`]), the socket the app answers it on, and
//! installing the command on `PATH`.

use ide_cli::args::{self, Command};
use ide_cli::{Request, Response, socket};
use ide_core::{IdeError, IdeResult, IpcPath};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::AppHandle;

/// First argument from `Contents/Resources/bin/openidea`.
pub(crate) const CLI_FLAG: &str = "--cli";
/// How long a starting app has to open its socket.
const START_TIMEOUT: Duration = Duration::from_secs(30);

/// Runs as the `openidea` command when started with [`CLI_FLAG`]; returns the exit code.
pub fn run(identifier: &str) -> Option<i32> {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() != Some(CLI_FLAG) {
        return None;
    }
    let args: Vec<String> = args.collect();
    #[cfg(target_os = "linux")]
    if desktop_entry_launch(&args, std::io::IsTerminal::is_terminal(&std::io::stdout())) {
        return Some(exec_app(&args));
    }
    #[cfg(windows)]
    ide_cli::attach_console();
    Some(match client(identifier, &args) {
        Ok(()) => 0,
        Err(message) => {
            eprintln!("openidea: {message}");
            1
        }
    })
}

/// The desktop entry starts `openidea`, `openidea --new-window` and `openidea <link>` by name, so the
/// command installed in `~/.local/bin` receives them when it shadows the packaged `/usr/bin/openidea`.
/// Those launches, the bare one and a link only when no terminal is attached, go to the app itself.
#[cfg(any(target_os = "linux", test))]
fn desktop_entry_launch(args: &[String], terminal: bool) -> bool {
    match args {
        [] => !terminal,
        [arg] => arg == "--new-window" || (!terminal && ide_cli::link::is_registered(arg)),
        _ => false,
    }
}

/// Replaces this process with the app, started with `args` as the desktop entry gives them.
#[cfg(target_os = "linux")]
fn exec_app(args: &[String]) -> i32 {
    use std::os::unix::process::CommandExt;
    let error = match std::env::current_exe() {
        Ok(exe) => std::process::Command::new(exe).args(args).exec(),
        Err(e) => e,
    };
    eprintln!("openidea: cannot start OpenIDEA: {error}");
    1
}

fn client(identifier: &str, args: &[String]) -> Result<(), String> {
    let cwd = std::env::current_dir().map_err(|e| format!("no working directory: {e}"))?;
    let command = args::parse(args, &cwd)?;
    let diff = matches!(command, Command::Diff(_));
    let new_window = matches!(command, Command::OpenInNewWindow(_));
    let link = if let Command::Link(link) = &command { Some(link.clone()) } else { None };
    let targets = match command {
        Command::Help => {
            print!("{}", args::USAGE);
            return Ok(());
        }
        Command::Version => {
            println!("OpenIDEA {}", env!("CARGO_PKG_VERSION"));
            println!("Build #{}", option_env!("OPENIDEA_BUILD").unwrap_or("dev"));
            return Ok(());
        }
        Command::McpServe => return crate::mcp_serve::run(identifier),
        Command::Open(targets) | Command::OpenInNewWindow(targets) | Command::Diff(targets) => targets,
        Command::Link(_) => Vec::new(),
    };
    let socket = socket::socket_path(identifier).ok_or("no cache directory for the OpenIDEA socket")?;
    let request = Request { diff, new_window, link, ..Request::open(targets) };
    let response = match socket::send(&socket, &request) {
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => {
            start_app()?;
            send_when_started(&socket, &request)?
        }
        sent => sent.map_err(|e| format!("cannot reach OpenIDEA: {e}"))?,
    };
    match response {
        Response::Ok => Ok(()),
        Response::Error { message } => Err(message),
    }
}

/// This executable, at a path that outlives this process.
pub(crate) fn executable() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    ide_cli::install::stable_executable(&exe, ide_host::data_dirs::app_image(&exe).as_deref())
        .map_err(|e| e.to_string())
}

/// Starts the app detached from this terminal: through Launch Services for a
/// bundle, else (a development build) this executable without [`CLI_FLAG`].
fn start_app() -> Result<(), String> {
    let exe = executable()?;
    let mut command = match app_bundle(&exe) {
        Some(bundle) => {
            let mut open = std::process::Command::new("/usr/bin/open");
            open.arg("-a").arg(bundle);
            open
        }
        None => std::process::Command::new(&exe),
    };
    command.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    ide_core::process::host_env(&mut command);
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0000_0008 | 0x0000_0200);
    command.spawn().map(drop).map_err(|e| format!("cannot start OpenIDEA: {e}"))
}

fn send_when_started(socket: &Path, request: &Request) -> Result<Response, String> {
    let start = Instant::now();
    loop {
        match socket::send(socket, request) {
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => {
                if start.elapsed() > START_TIMEOUT {
                    return Err("OpenIDEA did not start in time".into());
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            sent => return sent.map_err(|e| format!("cannot reach OpenIDEA: {e}")),
        }
    }
}

/// `….app` of the bundle executable `exe` (`….app/Contents/MacOS/openidea`).
fn app_bundle(exe: &Path) -> Option<PathBuf> {
    let bundle = exe.parent()?.parent()?.parent()?;
    (cfg!(target_os = "macos") && bundle.extension().is_some_and(|e| e == "app")).then(|| bundle.to_path_buf())
}

/// Answers the `openidea` command for this app: its targets open like paths from Finder.
pub fn serve(app: &AppHandle, identifier: &str) {
    let Some(socket) = socket::socket_path(identifier) else { return };
    let app = app.clone();
    let served = socket::serve(&socket, move |request| {
        if let Some(link) = request.link {
            return match crate::windows::open_link(&app, link) {
                Ok(()) => Response::Ok,
                Err(e) => Response::Error { message: e.message },
            };
        }
        let handle = app.clone();
        match app.run_on_main_thread(move || {
            if request.diff {
                let mut targets = request.targets.into_iter();
                if let (Some(left), Some(right)) = (targets.next(), targets.next()) {
                    let base = targets.next().map(|base| base.path.into());
                    crate::windows::open_diff_files(
                        &handle,
                        crate::windows::DiffFilesLaunch { left: left.path.into(), right: right.path.into(), base },
                    );
                }
            } else {
                crate::windows::open_targets(&handle, request.targets, request.new_window);
            }
        }) {
            Ok(()) => Response::Ok,
            Err(e) => Response::Error { message: format!("OpenIDEA cannot open windows: {e}") },
        }
    });
    if let Err(e) = served {
        tracing::warn!("cannot listen for the openidea command on {}: {e}", socket.display());
    }
}

fn install_error(e: std::io::Error) -> IdeError {
    if e.kind() == ErrorKind::Interrupted { IdeError::cancelled() } else { IdeError::internal(e.to_string()) }
}

/// Links the `openidea` command onto `PATH`; returns the link. Blocks while the
/// administrator password prompt is up.
pub fn install() -> IdeResult<crate::commands::window::CliInstallation> {
    let result = ide_cli::install::install_current().map_err(install_error)?;
    Ok(crate::commands::window::CliInstallation {
        path: result.path.into(),
        path_directory: result.path_directory.map(Into::into),
    })
}

/// Removes every installed `openidea` command link; returns them.
pub fn uninstall() -> IdeResult<Vec<IpcPath>> {
    let links = ide_cli::install::uninstall_current().map_err(install_error)?;
    Ok(links.into_iter().map(Into::into).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundle_of_the_app_executable() {
        let exe = Path::new("/Applications/OpenIDEA.app/Contents/MacOS/openidea");
        let expected = cfg!(target_os = "macos").then(|| PathBuf::from("/Applications/OpenIDEA.app"));
        assert_eq!(app_bundle(exe), expected);
        assert_eq!(app_bundle(Path::new("/repo/target/debug/openidea")), None);
    }

    #[test]
    fn desktop_entry_launches_go_to_the_app() {
        let args = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(desktop_entry_launch(&args(&[]), false));
        assert!(!desktop_entry_launch(&args(&[]), true));
        assert!(desktop_entry_launch(&args(&["--new-window"]), true));
        assert!(desktop_entry_launch(&args(&["--new-window"]), false));
        assert!(!desktop_entry_launch(&args(&["--new-window", "project"]), true));
        assert!(!desktop_entry_launch(&args(&["project"]), false));
        // A link clicked in a browser, whose errors the app shows; a terminal prints them itself.
        let link = "openidea://open?ssh=devbox&project=/srv/app";
        assert!(desktop_entry_launch(&args(&[link]), false));
        assert!(!desktop_entry_launch(&args(&[link]), true));
        assert!(!desktop_entry_launch(&args(&["ssh://devbox/srv/app"]), false));
    }
}
