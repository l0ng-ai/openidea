#![cfg(unix)]

use ide_core::pty::native_pty_system;
use portable_pty::{CommandBuilder, PtySize};
use std::alloc::{GlobalAlloc, Layout, System};
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::time::{Duration, Instant};

/// Rejects Rust heap allocations executed between `fork()` and `exec()` in a child process.
/// Once `GUARD_PARENT_PID` is set to the test runner's PID, any allocation in a forked child
/// before `exec()` exits immediately via async-signal-safe `libc::_exit(99)`.
struct NoPostForkAlloc;

static GUARD_PARENT_PID: AtomicI32 = AtomicI32::new(0);
const POST_FORK_ALLOC_EXIT_CODE: i32 = 99;

// SAFETY: delegates to `System` in the parent process and calls only async-signal-safe
// `getpid` / `_exit` when invoked from a forked child before `exec()`.
unsafe impl GlobalAlloc for NoPostForkAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let parent = GUARD_PARENT_PID.load(Ordering::Relaxed);
        // SAFETY: `getpid` and `_exit` are POSIX async-signal-safe.
        if parent != 0 && unsafe { libc::getpid() } != parent {
            unsafe { libc::_exit(POST_FORK_ALLOC_EXIT_CODE) };
        }
        // SAFETY: forwarded to the system allocator in the parent process.
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        let parent = GUARD_PARENT_PID.load(Ordering::Relaxed);
        // SAFETY: `getpid` and `_exit` are POSIX async-signal-safe.
        if parent != 0 && unsafe { libc::getpid() } != parent {
            unsafe { libc::_exit(POST_FORK_ALLOC_EXIT_CODE) };
        }
        // SAFETY: forwarded to the system allocator in the parent process.
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOC: NoPostForkAlloc = NoPostForkAlloc;

fn enable_post_fork_alloc_guard() {
    // SAFETY: `getpid` is always safe to call.
    GUARD_PARENT_PID.store(unsafe { libc::getpid() }, Ordering::Release);
}

/// Reads the PTY until it closes, starting before the child runs: on macOS a child's exit
/// waits for its output to drain, so nobody reading would leave it stuck exiting.
fn read_in_background(mut reader: Box<dyn Read + Send>) -> std::sync::mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = reader.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    rx
}

fn output_within(output: std::sync::mpsc::Receiver<Vec<u8>>, timeout: Duration) -> String {
    let bytes = output.recv_timeout(timeout).expect("timed out reading PTY output");
    String::from_utf8_lossy(&bytes).into_owned()
}

#[test]
fn spawn_does_not_allocate_between_fork_and_exec() {
    enable_post_fork_alloc_guard();

    let pair = native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
    let output = read_in_background(pair.master.try_clone_reader().unwrap());

    let mut cmd = CommandBuilder::new("/bin/sh");
    cmd.args(["-c", "printf PTY_OK"]);
    let mut child = pair.slave.spawn_command(cmd).unwrap();
    drop(pair.slave);

    let status = child.wait().unwrap();
    assert_ne!(
        status.exit_code(),
        POST_FORK_ALLOC_EXIT_CODE as u32,
        "PTY pre_exec performed heap allocation between fork() and exec()",
    );
    assert!(status.success(), "unexpected child status: {status}");

    let output = output_within(output, Duration::from_secs(5));
    assert!(output.contains("PTY_OK"), "unexpected PTY output: {output:?}");
}

#[test]
fn spawn_reports_exec_failure_instead_of_closing_error_pipe() {
    enable_post_fork_alloc_guard();

    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("bad-shebang.sh");
    fs::write(&script, "#!/nonexistent-openidea-pty-interpreter\n").unwrap();
    let mut perms = fs::metadata(&script).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&script, perms).unwrap();

    let pair = native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
    let cmd = CommandBuilder::new(&script);
    let err = pair.slave.spawn_command(cmd).expect_err("broken interpreter must fail spawn_command");
    let text = err.to_string();
    assert!(
        text.contains("No such file") || text.contains("not found") || text.contains("ENOENT"),
        "expected ENOENT error, got: {text}",
    );
}

#[test]
fn spawn_marks_leaked_non_cloexec_fds_close_on_exec() {
    enable_post_fork_alloc_guard();

    let mut fds = [-1; 2];
    // SAFETY: `fds` is a valid 2-element array for `pipe(2)`.
    assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
    let leaked_fd = fds[1];

    let pair = native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
    let mut cmd = CommandBuilder::new("/bin/sh");
    cmd.args(["-c", &format!("test ! -e /dev/fd/{leaked_fd}")]);
    let mut child = pair.slave.spawn_command(cmd).unwrap();
    drop(pair.slave);

    let status = child.wait().unwrap();
    // SAFETY: both descriptors were returned by `pipe(2)` above and are closed once here.
    unsafe {
        libc::close(fds[0]);
        libc::close(fds[1]);
    }
    assert!(status.success(), "child inherited non-CLOEXEC fd {leaked_fd}: {status}");
}

#[test]
fn pty_sets_controlling_terminal_size_and_roundtrips_io() {
    enable_post_fork_alloc_guard();

    let pair = native_pty_system().openpty(PtySize { rows: 30, cols: 100, pixel_width: 0, pixel_height: 0 }).unwrap();
    let initial = pair.master.get_size().unwrap();
    assert_eq!((initial.rows, initial.cols), (30, 100));
    assert!(pair.master.as_raw_fd().is_some());
    assert!(pair.master.tty_name().is_some());

    pair.master.resize(PtySize { rows: 40, cols: 120, pixel_width: 0, pixel_height: 0 }).unwrap();
    let resized = pair.master.get_size().unwrap();
    assert_eq!((resized.rows, resized.cols), (40, 120));

    let output = read_in_background(pair.master.try_clone_reader().unwrap());
    let mut writer = pair.master.take_writer().unwrap();
    assert!(pair.master.take_writer().is_err(), "take_writer must fail on second call");

    let mut cmd = CommandBuilder::new("/bin/sh");
    cmd.args(["-c", "stty size; tty; IFS= read -r line; printf 'ECHO:%s\\n' \"$line\""]);
    let mut child = pair.slave.spawn_command(cmd).unwrap();
    drop(pair.slave);

    writer.write_all(b"hello-pty\n").unwrap();
    writer.flush().unwrap();

    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        assert!(Instant::now() < deadline, "timed out waiting for PTY child");
        std::thread::sleep(Duration::from_millis(10));
    };
    assert!(status.success(), "unexpected child status: {status}");

    drop(writer);
    let output = output_within(output, Duration::from_secs(5));
    assert!(output.contains("40 120"), "expected resized dimensions in output: {output:?}");
    assert!(output.contains("/dev/"), "expected controlling tty path in output: {output:?}");
    assert!(output.contains("ECHO:hello-pty"), "expected echoed input in output: {output:?}");
}

#[test]
fn spawn_missing_command_reports_not_found() {
    enable_post_fork_alloc_guard();

    let pair = native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
    let err = pair
        .slave
        .spawn_command(CommandBuilder::new("/nonexistent-openidea-binary-xyz"))
        .expect_err("missing absolute binary must fail");
    let text = err.to_string();
    assert!(
        text.contains("No such file") || text.contains("not found"),
        "expected not-found error for absolute path, got: {text}",
    );

    let err = pair
        .slave
        .spawn_command(CommandBuilder::new("nonexistent-openidea-binary-xyz"))
        .expect_err("missing PATH binary must fail");
    let text = err.to_string();
    assert!(
        text.contains("No such file") || text.contains("not found"),
        "expected not-found error for PATH lookup, got: {text}",
    );
}

#[test]
fn concurrent_spawns_under_allocation_pressure() {
    enable_post_fork_alloc_guard();

    let stop = Arc::new(AtomicBool::new(false));
    let mut allocators = Vec::new();
    for _ in 0..4 {
        let stop = stop.clone();
        allocators.push(std::thread::spawn(move || {
            let mut scratch = Vec::new();
            while !stop.load(Ordering::Relaxed) {
                for size in [64usize, 512, 2072, 8192] {
                    scratch.push(vec![1u8; size]);
                }
                if scratch.len() > 128 {
                    scratch.clear();
                }
            }
        }));
    }

    let mut spawners = Vec::new();
    for _ in 0..4 {
        spawners.push(std::thread::spawn(|| {
            for _ in 0..5 {
                let pair = native_pty_system()
                    .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
                    .unwrap();
                let mut cmd = CommandBuilder::new("/bin/sh");
                cmd.args(["-c", "exit 0"]);
                let mut child = pair.slave.spawn_command(cmd).unwrap();
                drop(pair.slave);
                let status = child.wait().unwrap();
                assert!(status.success(), "child failed under concurrent spawns: {status}");
            }
        }));
    }

    for handle in spawners {
        handle.join().unwrap();
    }
    stop.store(true, Ordering::Relaxed);
    for handle in allocators {
        handle.join().unwrap();
    }
}
