use super::{FindError, Instance, endpoint, installation};
use ide_core::{IdeError, IdeResult, ipc_path::to_ipc};
use ide_dap::attach::{RawProcess, list_processes};
use ide_dap::cocos_attach::config;
use std::collections::BTreeSet;
use std::net::{Ipv4Addr, TcpListener};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use windows_sys::Win32::Foundation::{LocalFree, WAIT_TIMEOUT};
use windows_sys::Win32::System::Threading::{
    GetProcessId, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, WaitForSingleObject,
};
use windows_sys::Win32::UI::Shell::CommandLineToArgvW;

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

fn arguments(command_line: &str) -> Vec<String> {
    if command_line.is_empty() || command_line.contains('\0') {
        return vec![];
    }
    let line: Vec<u16> = command_line.encode_utf16().chain([0]).collect();
    let mut count = 0;
    // SAFETY: the command line is NUL-terminated. The system returns one LocalAlloc
    // block containing count pointers and their NUL-terminated UTF-16 strings.
    unsafe {
        let argv = CommandLineToArgvW(line.as_ptr(), &mut count);
        if argv.is_null() {
            return vec![];
        }
        let args = std::slice::from_raw_parts(argv, count as usize)
            .iter()
            .map(|&arg| {
                let mut n = 0;
                while *arg.add(n) != 0 {
                    n += 1;
                }
                String::from_utf16(std::slice::from_raw_parts(arg, n))
            })
            .collect::<Result<Vec<_>, _>>();
        LocalFree(argv.cast());
        args.unwrap_or_default()
    }
}

fn open_process(pid: u32) -> Option<OwnedHandle> {
    // SAFETY: OpenProcess returns a new handle. No termination rights are requested.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() { None } else { Some(OwnedHandle::from_raw_handle(handle)) }
    }
}

fn running(process: &OwnedHandle, pid: u32) -> bool {
    // SAFETY: the handle has query and synchronize access. A zero timeout never blocks.
    unsafe {
        GetProcessId(process.as_raw_handle()) == pid && WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_TIMEOUT
    }
}

fn key(word: &str) -> &str {
    word.split_once('=').map_or(word, |(name, _)| name)
}

fn refers_to(args: &[String], root: &Path) -> Result<bool, FindError> {
    let cfg = config();
    if args.iter().any(|arg| key(arg) == key(&cfg.child_process_argument)) {
        return Ok(false);
    }
    for (i, arg) in args.iter().enumerate() {
        if key(arg) != key(&cfg.game_view.project_argument) {
            continue;
        }
        let path = arg.split_once('=').map(|(_, value)| value).or_else(|| args.get(i + 1).map(String::as_str));
        let path = Path::new(path.ok_or(FindError::Ambiguous)?);
        if !path.is_absolute() {
            return Err(FindError::Ambiguous);
        }
        if installation::same(path, root) || installation::local(path).is_some_and(|p| installation::same(&p, root)) {
            return Ok(true);
        }
    }
    Ok(false)
}

// A build or an unrecognized invocation on the same project must not trigger
// another launch. Only the Dashboard and interactive editor switches are valid.
fn port(args: &[String], exe: &Path) -> Result<Option<u16>, FindError> {
    let cfg = config();
    let game = &cfg.game_view;
    let mut args = args.iter().peekable();
    if let Some(first) = args.peek()
        && exe.parent().is_some_and(|dir| installation::same(&dir.join(&game.creator_archive), Path::new(first)))
    {
        args.next();
    }
    let mut seen = BTreeSet::new();
    let mut port = None;
    while let Some(arg) = args.next() {
        let name = key(arg);
        if !seen.insert(name) {
            return Err(FindError::Ambiguous);
        }
        let value = arg
            .split_once('=')
            .map(|(_, v)| v)
            .or_else(|| args.next().map(String::as_str))
            .filter(|v| !v.is_empty() && !v.starts_with("--"))
            .ok_or(FindError::Unsupported)?;
        if name == key(&game.project_argument) || name == key(&cfg.user_data_dir_argument) {
            continue;
        }
        if name == key(&game.upgrade_dialog_argument) && matches!(value, "true" | "false") {
            continue;
        }
        if name == key(&cfg.cdp_address_argument)
            && value == game.debug_host
            && value.parse() == Ok(Ipv4Addr::LOCALHOST)
        {
            continue;
        }
        if name == key(&cfg.cdp_port_argument) && value.bytes().all(|c| c.is_ascii_digit()) {
            port = Some(value.parse::<u16>().ok().filter(|p| *p != 0).ok_or(FindError::Unsupported)?);
            continue;
        }
        return Err(FindError::Unsupported);
    }
    Ok(port)
}

fn select<'a>(root: &Path, processes: &'a [RawProcess]) -> Result<Option<(&'a RawProcess, Option<u16>)>, FindError> {
    let mut found = None;
    for row in processes {
        let exe = Path::new(&row.exe);
        if row.pid == 0 || !installation::editor_name(exe) {
            continue;
        }
        // list_processes returns just the image path when it cannot read
        // the command line. An unreadable editor is not evidence of an idle project.
        if row.args == row.exe {
            return Err(FindError::Unavailable);
        }
        let argv = arguments(&row.args);
        let args = argv.get(1..).ok_or(FindError::Unavailable)?;
        if !refers_to(args, root)? {
            continue;
        }
        if found.is_some() {
            return Err(FindError::Ambiguous);
        }
        found = Some((row, port(args, exe)?));
    }
    Ok(found)
}

pub(in super::super) fn find(root: &Path) -> Result<Option<Instance>, FindError> {
    let version = installation::project_version(root).ok_or(FindError::Unsupported)?;
    let snapshot = list_processes().map_err(|_| FindError::Unavailable)?;
    let Some((row, port)) = select(root, &snapshot)? else { return Ok(None) };
    let process = open_process(row.pid).ok_or(FindError::Unavailable)?;
    let executable = PathBuf::from(&row.exe);
    let _files = installation::verify(&executable, root, &version).ok_or(FindError::Unsupported)?;

    // The PID could have been recycled before OpenProcess. Compare both the
    // actual image and command line again while holding the process handle.
    let current = list_processes().map_err(|_| FindError::Unavailable)?;
    let Some((now, _)) = select(root, &current)? else { return Err(FindError::Unavailable) };
    if row.pid != now.pid || row.exe != now.exe || row.args != now.args || !running(&process, row.pid) {
        return Err(FindError::Unavailable);
    }
    Ok(Some(Instance { pid: row.pid, port, executable, process: process.into() }))
}

pub(in super::super) fn owns_endpoint(instance: &Instance) -> bool {
    let Some(port) = instance.port else { return false };
    running(&instance.process, instance.pid)
        && endpoint::owned(instance.pid, port)
        && running(&instance.process, instance.pid)
}

// If the user already has the same release open for another project, its
// verified installation can be offered without guessing any filesystem paths.
pub(in super::super) fn suggested_editor(root: &Path) -> Option<PathBuf> {
    let version = installation::project_version(root)?;
    let paths: BTreeSet<_> = list_processes()
        .ok()?
        .into_iter()
        .map(|row| PathBuf::from(row.exe))
        .filter(|p| installation::editor_name(p))
        .collect();
    let mut matches = paths.into_iter().filter(|path| installation::verify(path, root, &version).is_some());
    let first = matches.next()?;
    matches.next().is_none().then_some(first)
}

#[cfg(test)]
fn test_profile(root: &Path, fixture: Option<&Path>, profile: Option<&Path>) -> IdeResult<Option<PathBuf>> {
    if !fixture.and_then(installation::local).is_some_and(|target| installation::same(&target, root)) {
        return Ok(None);
    }
    let dir = profile
        .and_then(installation::local)
        .filter(|p| p.is_dir() && !p.ancestors().any(|a| installation::same(a, root)))
        .filter(|p| !root.ancestors().any(|a| installation::same(a, p)))
        .ok_or_else(|| IdeError::invalid("Provide a dedicated temporary Game View test profile."))?;
    Ok(Some(dir))
}

fn command(root: &Path, exe: &Path, port: u16) -> IdeResult<Command> {
    let cfg = config();
    let game = &cfg.game_view;
    if game.debug_host.parse() != Ok(Ipv4Addr::LOCALHOST) || port == 0 {
        return Err(IdeError::invalid("Game View requires a local debugging address and a dedicated port."));
    }
    let mut cmd = Command::new(exe);
    cmd.current_dir(exe.parent().ok_or_else(IdeError::cancelled)?)
        .arg(&game.project_argument)
        .arg(to_ipc(root))
        .arg(format!("{}={}", key(&cfg.cdp_address_argument), game.debug_host))
        .arg(format!("{}={port}", key(&cfg.cdp_port_argument)))
        .env_remove("ELECTRON_RUN_AS_NODE")
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(test)]
    if let Some(profile) = test_profile(
        root,
        std::env::var_os("OPENIDEA_COCOS_GAME_FIXTURE").as_deref().map(Path::new),
        std::env::var_os("OPENIDEA_COCOS_TEST_PROFILE").as_deref().map(Path::new),
    )? {
        cmd.arg(format!("{}={}", key(&cfg.user_data_dir_argument), to_ipc(&profile)));
    }
    Ok(cmd)
}

pub(in super::super) fn launch(root: &Path, executable: &Path, can_launch: impl FnOnce() -> bool) -> IdeResult<()> {
    let _project =
        installation::directories(root).ok_or_else(|| IdeError::invalid("Choose a local project directory."))?;
    let version = installation::project_version(root).ok_or_else(|| {
        IdeError::invalid("Game View requires a local Creator project with a declared editor version.")
    })?;
    let _editor = installation::verify(executable, root, &version).ok_or_else(|| {
        IdeError::invalid(format!("Choose the signed Creator {version} executable outside the project directory."))
    })?;
    if !matches!(find(root), Ok(None)) {
        return Err(IdeError::unavailable(
            "Creator may already be open for this project. Save and close it before starting Game View debugging.",
        ));
    }
    // Reserve a dynamic port until launch. Ownership is checked separately
    // before a new listener can qualify as this project's debugger.
    let reservation = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let mut cmd = command(root, executable, reservation.local_addr()?.port())?;
    drop(reservation);
    // The window can close or revoke trust while Windows verifies the editor.
    if !can_launch() {
        return Err(IdeError::cancelled());
    }
    cmd.spawn().map_err(|_| IdeError::unavailable("Could not start the verified Creator installation."))?;
    Ok(())
}
