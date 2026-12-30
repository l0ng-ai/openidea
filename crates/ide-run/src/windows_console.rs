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

pub fn interrupt(job: &ide_core::process::Job, pid: u32) -> bool {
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
    use ide_core::process::Job;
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
        launch_in(pm, dir, mode, false)
    }

    fn launch_in(pm: &ProcessManager, dir: &std::path::Path, mode: &str, emulate_terminal: bool) -> RunId {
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
            extras: crate::RunExtras { emulate_terminal, ..Default::default() },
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
    fn first_stop_interrupts_a_program_in_a_terminal() {
        let pm = ProcessManager::new();
        let dir = tempfile::tempdir().unwrap();
        let id = launch_in(&pm, dir.path(), "exit", true);
        pm.stop(id).unwrap();
        wait_for(|| pm.exit_code(id).unwrap().is_some());
        assert!(dir.path().join("interrupted").exists());
        assert_eq!(pm.exit_code(id).unwrap(), Some(Some(0)));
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

    static PARENT_NOTIFIED: AtomicBool = AtomicBool::new(false);

    unsafe extern "system" fn on_parent_ctrl_c(event: u32) -> i32 {
        if event == CTRL_C_EVENT {
            PARENT_NOTIFIED.store(true, Ordering::Release);
        }
        1
    }

    /// A stand-in for a dap adapter: launched without a window, it launches the program
    /// under test as a child that shares its console, and keeps its own Ctrl+C handler,
    /// as `dlv dap` does. Reports the child's pid and stays until told to stop.
    #[test]
    fn debugger_child() {
        let Ok(mode) = std::env::var("OPENIDEA_TEST_DEBUG_CHILD") else { return };
        // SAFETY: the callback and its atomic live for the entire process.
        assert_ne!(unsafe { SetConsoleCtrlHandler(Some(on_parent_ctrl_c), 1) }, 0);
        let mut child = Command::new(std::env::current_exe().unwrap());
        child.args(["--exact", "windows_console::tests::console_child"]).env("OPENIDEA_TEST_CTRL_C", mode);
        let mut child = child.spawn().unwrap();
        std::fs::write("child-pid", child.id().to_string()).unwrap();
        let _status = child.wait().unwrap();
        // A debugger keeps the session open after its program ends; leave only when the
        // session is stopped, so the test can observe the shared Ctrl+C in between.
        wait_for(|| std::path::Path::new("stop").exists());
        std::fs::write("parent-notified", if PARENT_NOTIFIED.load(Ordering::Acquire) { "1" } else { "0" }).unwrap();
    }

    fn spawn_debugger(dir: &std::path::Path, mode: &str) -> (std::process::Child, Job) {
        let mut parent = Command::new(std::env::current_exe().unwrap());
        parent
            .args(["--exact", "windows_console::tests::debugger_child"])
            .env("OPENIDEA_TEST_DEBUG_CHILD", mode)
            .current_dir(dir)
            .creation_flags(ide_core::process::CREATE_NO_WINDOW)
            .stdin(Stdio::null());
        let parent = parent.spawn().unwrap();
        let job = Job::for_child(&parent).expect("job for the adapter child");
        // `console_child` writes `ready` into the shared cwd once its handler is set.
        wait_for(|| dir.join("ready").exists());
        (parent, job)
    }

    fn debuggee_pid(dir: &std::path::Path) -> u32 {
        std::fs::read_to_string(dir.join("child-pid")).unwrap().trim().parse().unwrap()
    }

    #[test]
    fn debugger_stop_interrupts_the_shared_console_program() {
        let dir = tempfile::tempdir().unwrap();
        let (mut parent, job) = spawn_debugger(dir.path(), "exit");
        let pid = debuggee_pid(dir.path());
        assert!(job.contains_pid(pid), "the program is in the adapter's job");
        assert!(interrupt(&job, pid), "the interrupt was sent to the program");
        wait_for(|| dir.path().join("interrupted").exists());
        wait_for(|| !ide_core::process::process_alive(pid));
        // The adapter shares the console, so the same Ctrl+C reached its handler too —
        // and it must survive it, as `dlv dap` does.
        std::fs::write(dir.path().join("stop"), "").unwrap();
        wait_for(|| dir.path().join("parent-notified").exists());
        assert_eq!(std::fs::read_to_string(dir.path().join("parent-notified")).unwrap().trim(), "1");
        wait_for(|| parent.try_wait().unwrap().is_some());
    }

    #[test]
    fn second_debugger_stop_forces_the_job() {
        let dir = tempfile::tempdir().unwrap();
        let (_parent, job) = spawn_debugger(dir.path(), "ignore");
        let pid = debuggee_pid(dir.path());
        assert!(interrupt(&job, pid));
        wait_for(|| dir.path().join("interrupted").exists());
        // The program handled the Ctrl+C but ignored it: it is still running, so the
        // session's next stop ends the whole job, adapter included.
        assert!(job.is_running());
        assert!(job.terminate());
        wait_for(|| !job.is_running());
    }
}
