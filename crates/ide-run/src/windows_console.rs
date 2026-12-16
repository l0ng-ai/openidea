//! A console attachment and its control handlers are process-wide. Only a short-lived
//! helper attaches to the run, so simultaneous Stops cannot detach the IDE or each other.
use std::os::windows::io::{FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use windows_sys::Win32::System::Console::{
    AttachConsole, CTRL_C_EVENT, FreeConsole, GenerateConsoleCtrlEvent, SetConsoleCtrlHandler,
};
use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

#[cfg(not(test))]
const INTERRUPT: &str = "--openidea-run-interrupt";

/// Called before starting the desktop app or server.
pub fn run_interrupt_helper() -> Option<i32> {
    #[cfg(not(test))]
    let pid = {
        let mut args = std::env::args_os().skip(1);
        if args.next()?.as_os_str() != INTERRUPT {
            return None;
        }
        args.next()?.to_str()?.parse::<u32>().ok()?
    };
    #[cfg(test)]
    let pid = std::env::var("OPENIDEA_TEST_INTERRUPT_PID").ok()?.parse::<u32>().ok()?;
    // SAFETY: only this helper's console changes. Attaching resets its handler table,
    // so ignore Ctrl+C afterwards. Exit detaches the helper even on failure.
    let sent = unsafe {
        FreeConsole();
        AttachConsole(pid) != 0 && SetConsoleCtrlHandler(None, 1) != 0 && GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0) != 0
    };
    Some(if sent { 0 } else { 1 })
}

pub(crate) fn interrupt(job: &ide_core::process::Job, pid: u32) -> bool {
    // Pin the process object until the helper has attached. A launcher may already
    // have exited and left its job alive, in which case its old PID is not a target.
    // SAFETY: a successful OpenProcess returns an owned handle.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return false;
    }
    // SAFETY: the handle is non-null and owned by this call.
    let _process = unsafe { OwnedHandle::from_raw_handle(handle) };
    if !job.contains_pid(pid) {
        return false;
    }
    let Ok(exe) = std::env::current_exe() else { return false };
    let mut helper = Command::new(exe);
    #[cfg(test)]
    helper
        .args(["--exact", "windows_console::tests::interrupt_helper"])
        .env("OPENIDEA_TEST_INTERRUPT_PID", pid.to_string());
    #[cfg(not(test))]
    helper.arg(INTERRUPT).arg(pid.to_string());
    helper
        .creation_flags(ide_core::process::CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ProcessManager, RunConfig, StartOptions};
    use ide_core::RunId;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    #[test]
    fn interrupt_helper() {
        if let Some(code) = run_interrupt_helper() {
            std::process::exit(code);
        }
    }

    static INTERRUPTED: AtomicBool = AtomicBool::new(false);

    unsafe extern "system" fn on_interrupt(event: u32) -> i32 {
        if event != CTRL_C_EVENT {
            return 0;
        }
        INTERRUPTED.store(true, Ordering::Release);
        1
    }

    #[test]
    fn console_child() {
        let Ok(mode) = std::env::var("OPENIDEA_TEST_CTRL_C") else { return };
        // SAFETY: the callback and its atomic live for the entire process.
        assert_ne!(unsafe { SetConsoleCtrlHandler(Some(on_interrupt), 1) }, 0);
        std::fs::write("ready", "").unwrap();
        wait_for(|| INTERRUPTED.load(Ordering::Acquire));
        std::fs::write("interrupted", "").unwrap();
        if mode == "ignore" {
            std::thread::sleep(Duration::from_secs(60));
        }
    }

    fn wait_for(mut ready: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !ready() {
            assert!(Instant::now() < deadline, "timed out waiting for console child");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn launch(pm: &ProcessManager, dir: &std::path::Path, mode: &str) -> RunId {
        let cfg = RunConfig {
            id: mode.into(),
            name: mode.into(),
            kind: "shell".into(),
            command: std::env::current_exe().unwrap().display().to_string(),
            args: vec!["--exact".into(), "windows_console::tests::console_child".into()],
            cwd: None,
            env: [("OPENIDEA_TEST_CTRL_C".into(), mode.into())].into(),
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: true,
            extras: Default::default(),
        };
        let run = pm.start(dir, &cfg, &StartOptions::default(), Arc::new(|_| {}), Box::new(|_| {})).unwrap();
        wait_for(|| dir.join("ready").exists());
        run.id
    }

    #[test]
    fn first_stop_interrupts_only_its_own_console() {
        let pm = ProcessManager::new();
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let first = launch(&pm, a.path(), "exit");
        let other = launch(&pm, b.path(), "other");
        pm.stop(first).unwrap();
        wait_for(|| pm.exit_code(first).unwrap().is_some());
        assert_eq!(pm.exit_code(first).unwrap(), Some(Some(0)));
        assert!(a.path().join("interrupted").exists());
        assert!(!b.path().join("interrupted").exists());
        assert!(pm.pid(other).is_some());
        pm.stop(other).unwrap();
        wait_for(|| pm.exit_code(other).unwrap().is_some());
    }

    #[test]
    fn first_stop_forces_exit_after_grace() {
        let pm = ProcessManager::new();
        let dir = tempfile::tempdir().unwrap();
        let id = launch(&pm, dir.path(), "ignore");
        let start = Instant::now();
        let grace = Duration::from_secs(1);
        pm.stop_with_grace(id, grace).unwrap();
        wait_for(|| pm.exit_code(id).unwrap().is_some());
        assert!(dir.path().join("interrupted").exists());
        assert!(start.elapsed() >= grace);
        assert_eq!(pm.exit_code(id).unwrap(), Some(Some(1)));
    }

    #[test]
    fn second_stop_skips_the_remaining_grace() {
        let pm = ProcessManager::new();
        let dir = tempfile::tempdir().unwrap();
        let id = launch(&pm, dir.path(), "ignore");
        pm.stop_with_grace(id, Duration::from_secs(60)).unwrap();
        wait_for(|| dir.path().join("interrupted").exists());
        assert!(pm.pid(id).is_some());
        pm.stop(id).unwrap();
        wait_for(|| pm.exit_code(id).unwrap().is_some());
        assert_eq!(pm.exit_code(id).unwrap(), Some(Some(1)));
    }
}
