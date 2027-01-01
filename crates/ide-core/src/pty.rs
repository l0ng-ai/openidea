//! The PTY backend shared by terminals, Run consoles and debugger launchers.

pub fn native_pty_system() -> Box<dyn portable_pty::PtySystem + Send> {
    #[cfg(unix)]
    {
        Box::new(unix::UnixPtySystem)
    }
    #[cfg(windows)]
    {
        if let Some(build) = crate::platform::windows_build_number().filter(|b| !conpty_supported(*b)) {
            return Box::new(windows::Unsupported(build));
        }
        windows::initialize();
        portable_pty::native_pty_system()
    }
    #[cfg(not(any(unix, windows)))]
    {
        portable_pty::native_pty_system()
    }
}

#[cfg(unix)]
mod unix {
    use anyhow::Error;
    use portable_pty::{Child, CommandBuilder, MasterPty, PtyPair, PtySize, PtySystem, SlavePty};
    use std::ffi::{CStr, CString, OsStr, OsString};
    use std::fs::File;
    use std::io::{self, Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::process::CommandExt;
    use std::path::{Component, Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// Unix PTY backend with a strictly async-signal-safe `pre_exec` hook.
    ///
    /// `portable-pty` 0.9 calls `close_random_fds()` inside `pre_exec`, which runs
    /// `std::fs::read_dir("/dev/fd")` (`opendir` -> `calloc`) and allocates `Vec`/`OsString`
    /// between `fork()` and `exec()` in a multithreaded process. When another thread holds an
    /// allocator lock at `fork()` time (e.g. Zig's `SmpAllocator` in musl `openidea-server`
    /// builds, which has no `atfork` handler and spins in userspace), the child hangs forever
    /// burning 100% CPU. Closing every fd > 2 also closes Rust `std::process::Command`'s
    /// internal `O_CLOEXEC` exec-error pipe.
    pub(super) struct UnixPtySystem;

    impl PtySystem for UnixPtySystem {
        fn openpty(&self, size: PtySize) -> anyhow::Result<PtyPair> {
            let mut master: RawFd = -1;
            let mut slave: RawFd = -1;
            let mut ws = winsize(size);

            // SAFETY: `master`, `slave`, and `ws` are valid writable pointers; null name and
            // termios pointers are permitted by `openpty(3)`. BSD/macOS require `*mut winsize`.
            #[allow(clippy::unnecessary_mut_passed)]
            if unsafe { libc::openpty(&mut master, &mut slave, ptr::null_mut(), ptr::null_mut(), &mut ws) } != 0 {
                anyhow::bail!("failed to openpty: {:?}", io::Error::last_os_error());
            }

            // SAFETY: `openpty` succeeded and returned two fresh owned descriptors.
            let master = unsafe { OwnedFd::from_raw_fd(master) };
            let slave = unsafe { OwnedFd::from_raw_fd(slave) };

            set_cloexec(master.as_raw_fd())?;
            set_cloexec(slave.as_raw_fd())?;
            let tty_name = tty_name(slave.as_raw_fd());

            Ok(PtyPair {
                slave: Box::new(UnixSlavePty { fd: slave }),
                master: Box::new(UnixMasterPty { fd: master, took_writer: AtomicBool::new(false), tty_name }),
            })
        }
    }

    struct UnixMasterPty {
        fd: OwnedFd,
        took_writer: AtomicBool,
        tty_name: Option<PathBuf>,
    }

    struct UnixSlavePty {
        fd: OwnedFd,
    }

    struct PtyRead(File);

    impl Read for PtyRead {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            match self.0.read(buf) {
                // Linux reports EIO when reading from the PTY master after the last slave closes.
                Err(err) if err.raw_os_error() == Some(libc::EIO) => Ok(0),
                other => other,
            }
        }
    }

    struct UnixMasterWriter(File);

    impl Write for UnixMasterWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.write(buf)
        }

        fn flush(&mut self) -> io::Result<()> {
            self.0.flush()
        }
    }

    impl Drop for UnixMasterWriter {
        fn drop(&mut self) {
            let mut termios = std::mem::MaybeUninit::<libc::termios>::zeroed();
            // SAFETY: `self.0` is an open PTY master fd and `termios` is valid writable storage.
            if unsafe { libc::tcgetattr(self.0.as_raw_fd(), termios.as_mut_ptr()) } == 0 {
                // SAFETY: initialized by `tcgetattr` returning 0.
                let eot = unsafe { termios.assume_init().c_cc[libc::VEOF] };
                if eot != 0 {
                    let _ = self.0.write_all(&[b'\n', eot]);
                }
            }
        }
    }

    impl MasterPty for UnixMasterPty {
        #[allow(clippy::cast_lossless, clippy::unnecessary_cast)]
        fn resize(&self, size: PtySize) -> Result<(), Error> {
            let ws = winsize(size);
            // SAFETY: `self.fd` is an open PTY master fd and `&ws` points to a valid `winsize`.
            if unsafe { libc::ioctl(self.fd.as_raw_fd(), libc::TIOCSWINSZ as _, &ws as *const libc::winsize) } != 0 {
                anyhow::bail!("failed to ioctl(TIOCSWINSZ): {:?}", io::Error::last_os_error());
            }
            Ok(())
        }

        #[allow(clippy::cast_lossless, clippy::unnecessary_cast)]
        fn get_size(&self) -> Result<PtySize, Error> {
            // SAFETY: `libc::winsize` is a plain C struct valid when zeroed.
            let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
            // SAFETY: `self.fd` is an open PTY master fd and `&mut ws` is valid writable storage.
            if unsafe { libc::ioctl(self.fd.as_raw_fd(), libc::TIOCGWINSZ as _, &mut ws as *mut libc::winsize) } != 0 {
                anyhow::bail!("failed to ioctl(TIOCGWINSZ): {:?}", io::Error::last_os_error());
            }
            Ok(PtySize { rows: ws.ws_row, cols: ws.ws_col, pixel_width: ws.ws_xpixel, pixel_height: ws.ws_ypixel })
        }

        fn try_clone_reader(&self) -> Result<Box<dyn Read + Send>, Error> {
            Ok(Box::new(PtyRead(File::from(self.fd.try_clone()?))))
        }

        fn take_writer(&self) -> Result<Box<dyn Write + Send>, Error> {
            if self.took_writer.swap(true, Ordering::AcqRel) {
                anyhow::bail!("cannot take writer more than once");
            }
            Ok(Box::new(UnixMasterWriter(File::from(self.fd.try_clone()?))))
        }

        fn process_group_leader(&self) -> Option<libc::pid_t> {
            // SAFETY: `self.fd` is an open PTY master fd.
            match unsafe { libc::tcgetpgrp(self.fd.as_raw_fd()) } {
                pid if pid > 0 => Some(pid),
                _ => None,
            }
        }

        fn as_raw_fd(&self) -> Option<RawFd> {
            Some(self.fd.as_raw_fd())
        }

        fn tty_name(&self) -> Option<PathBuf> {
            self.tty_name.clone()
        }
    }

    impl SlavePty for UnixSlavePty {
        fn spawn_command(&self, builder: CommandBuilder) -> Result<Box<dyn Child + Send + Sync>, Error> {
            let mut cmd = build_command(&builder)?;
            let controlling_tty = builder.get_controlling_tty();

            let stdin = self.fd.try_clone()?;
            let stdout = self.fd.try_clone()?;
            let stderr = self.fd.try_clone()?;
            cmd.stdin(Stdio::from(stdin)).stdout(Stdio::from(stdout)).stderr(Stdio::from(stderr));
            let fd_limit = cloexec_scan_limit();

            // SAFETY: every call inside `pre_exec` is strictly POSIX async-signal-safe
            // (no heap allocation, no locks, no `opendir`/stdio/Rust `std::fs`).
            unsafe {
                cmd.pre_exec(move || {
                    for signo in
                        [libc::SIGCHLD, libc::SIGHUP, libc::SIGINT, libc::SIGQUIT, libc::SIGTERM, libc::SIGALRM]
                    {
                        libc::signal(signo, libc::SIG_DFL);
                    }

                    let mut empty_set = std::mem::MaybeUninit::<libc::sigset_t>::uninit();
                    libc::sigemptyset(empty_set.as_mut_ptr());
                    libc::sigprocmask(libc::SIG_SETMASK, empty_set.as_ptr(), ptr::null_mut());

                    if libc::setsid() == -1 {
                        return Err(io::Error::last_os_error());
                    }

                    #[allow(clippy::cast_lossless, clippy::unnecessary_cast)]
                    if controlling_tty && libc::ioctl(0, libc::TIOCSCTTY as _, 0) == -1 {
                        return Err(io::Error::last_os_error());
                    }

                    // Mark leaked non-CLOEXEC descriptors >= 3 close-on-exec instead of closing
                    // them before `execve`, keeping Rust `std::process::Command`'s internal
                    // O_CLOEXEC exec-error pipe intact. One syscall on Linux 5.11+; elsewhere
                    // (macOS, older kernels) `fcntl` on each descriptor below the limit.
                    #[cfg(target_os = "linux")]
                    let marked = libc::syscall(
                        libc::SYS_close_range,
                        3 as libc::c_uint,
                        libc::c_uint::MAX,
                        libc::CLOSE_RANGE_CLOEXEC as libc::c_uint,
                    ) == 0;
                    #[cfg(not(target_os = "linux"))]
                    let marked = false;
                    if !marked {
                        for fd in 3..fd_limit {
                            let flags = libc::fcntl(fd, libc::F_GETFD);
                            if flags != -1 && flags & libc::FD_CLOEXEC == 0 {
                                libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
                            }
                        }
                    }

                    Ok(())
                });
            }

            let mut child = cmd.spawn()?;
            child.stdin.take();
            child.stdout.take();
            child.stderr.take();
            Ok(Box::new(child))
        }
    }

    /// Descriptors the child's `pre_exec` checks when `close_range` is unavailable: the open
    /// file limit, read before `fork` (bounded so a huge or unlimited limit stays cheap).
    fn cloexec_scan_limit() -> RawFd {
        const MAX_SCAN: RawFd = 65_536;
        let mut limit = std::mem::MaybeUninit::<libc::rlimit>::uninit();
        // SAFETY: `limit` is valid writable storage for `getrlimit`.
        if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, limit.as_mut_ptr()) } != 0 {
            return MAX_SCAN;
        }
        // SAFETY: initialized by `getrlimit` returning 0.
        let current = unsafe { limit.assume_init() }.rlim_cur;
        if current == libc::RLIM_INFINITY {
            MAX_SCAN
        } else {
            RawFd::try_from(current).unwrap_or(MAX_SCAN).min(MAX_SCAN)
        }
    }

    fn winsize(size: PtySize) -> libc::winsize {
        libc::winsize {
            ws_row: size.rows,
            ws_col: size.cols,
            ws_xpixel: size.pixel_width,
            ws_ypixel: size.pixel_height,
        }
    }

    fn set_cloexec(fd: RawFd) -> anyhow::Result<()> {
        // SAFETY: `fd` is an open descriptor owned by the caller.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        if flags == -1 {
            anyhow::bail!("fcntl to read flags failed: {:?}", io::Error::last_os_error());
        }
        // SAFETY: `fd` is open and `flags | FD_CLOEXEC` is a valid flag mask.
        if unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } == -1 {
            anyhow::bail!("fcntl to set CLOEXEC failed: {:?}", io::Error::last_os_error());
        }
        Ok(())
    }

    fn tty_name(fd: RawFd) -> Option<PathBuf> {
        let mut buf = vec![0 as libc::c_char; 128];
        loop {
            // SAFETY: `buf` is writable for `buf.len()` bytes.
            let res = unsafe { libc::ttyname_r(fd, buf.as_mut_ptr(), buf.len()) };
            if res == libc::ERANGE {
                if buf.len() > 64 * 1024 {
                    return None;
                }
                buf.resize(buf.len() * 2, 0);
                continue;
            }
            if res == 0 {
                // SAFETY: `ttyname_r` writes a NUL-terminated path into `buf` on success.
                let cstr = unsafe { CStr::from_ptr(buf.as_ptr()) };
                return Some(PathBuf::from(OsStr::from_bytes(cstr.to_bytes())));
            }
            return None;
        }
    }

    fn build_command(builder: &CommandBuilder) -> anyhow::Result<Command> {
        let home = home_dir(builder);
        let dir = builder.get_cwd().filter(|dir| Path::new(dir).is_dir()).cloned().unwrap_or(home);
        let shell = resolve_shell(builder);

        let mut cmd = if builder.is_default_prog() {
            let mut cmd = Command::new(&shell);
            let shell_str = shell.to_string_lossy();
            let basename = shell_str.rsplit('/').next().unwrap_or(&shell_str);
            cmd.arg0(format!("-{basename}"));
            cmd
        } else {
            let argv = builder.get_argv();
            let resolved = search_path(&argv[0], &dir, builder.get_env("PATH"))?;
            let mut cmd = Command::new(&resolved);
            cmd.arg0(&argv[0]);
            cmd.args(&argv[1..]);
            cmd
        };

        cmd.current_dir(&dir);
        cmd.env_clear();
        cmd.env("SHELL", &shell);
        for (k, v) in builder.iter_full_env_as_str() {
            cmd.env(k, v);
        }
        // `CommandBuilder` only exposes a UTF-8 env iterator; preserve any non-UTF-8
        // host environment variables still retained by the builder.
        for (k, _) in std::env::vars_os() {
            if let Some(v) = builder.get_env(&k)
                && (k.to_str().is_none() || v.to_str().is_none())
            {
                cmd.env(&k, v);
            }
        }

        Ok(cmd)
    }

    fn home_dir(builder: &CommandBuilder) -> OsString {
        if let Some(home) = builder.get_env("HOME") {
            return home.to_os_string();
        }
        passwd_fields().and_then(|(dir, _)| dir).unwrap_or_else(|| OsString::from("/"))
    }

    fn resolve_shell(builder: &CommandBuilder) -> OsString {
        if let Some(shell) = builder.get_env("SHELL")
            && access_ok(Path::new(shell), libc::X_OK).is_ok()
        {
            return shell.to_os_string();
        }
        if let Some((_, Some(shell))) = passwd_fields()
            && access_ok(Path::new(&shell), libc::X_OK).is_ok()
        {
            return shell;
        }
        OsString::from("/bin/sh")
    }

    fn passwd_fields() -> Option<(Option<OsString>, Option<OsString>)> {
        // SAFETY: `getuid` is always safe.
        let uid = unsafe { libc::getuid() };
        // SAFETY: `sysconf(_SC_GETPW_R_SIZE_MAX)` is always safe.
        let mut buf_len = match unsafe { libc::sysconf(libc::_SC_GETPW_R_SIZE_MAX) } {
            n if n > 0 => n as usize,
            _ => 1024,
        };
        loop {
            let mut pwd = std::mem::MaybeUninit::<libc::passwd>::uninit();
            let mut result = ptr::null_mut();
            let mut buf = vec![0 as libc::c_char; buf_len];
            // SAFETY: `pwd`, `buf`, and `result` are valid writable pointers for `buf_len` bytes.
            let rc = unsafe { libc::getpwuid_r(uid, pwd.as_mut_ptr(), buf.as_mut_ptr(), buf.len(), &mut result) };
            if rc == libc::ERANGE && buf_len < 64 * 1024 {
                buf_len *= 2;
                continue;
            }
            if rc != 0 || result.is_null() {
                return None;
            }
            // SAFETY: `getpwuid_r` succeeded with non-null `result` pointing to initialized `pwd`
            // whose strings live in `buf`.
            let (dir, shell) = unsafe {
                let entry = &*result;
                let dir = (!entry.pw_dir.is_null())
                    .then(|| OsStr::from_bytes(CStr::from_ptr(entry.pw_dir).to_bytes()).to_os_string());
                let shell = (!entry.pw_shell.is_null())
                    .then(|| OsStr::from_bytes(CStr::from_ptr(entry.pw_shell).to_bytes()).to_os_string());
                (dir, shell)
            };
            return Some((dir, shell));
        }
    }

    fn access_ok(path: &Path, mode: libc::c_int) -> io::Result<()> {
        let cpath = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains interior NUL byte"))?;
        // SAFETY: `cpath` is a NUL-terminated path string.
        if unsafe { libc::access(cpath.as_ptr(), mode) } == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
    }

    fn search_path(exe: &OsStr, cwd: &OsStr, path_env: Option<&OsStr>) -> anyhow::Result<OsString> {
        if exe.is_empty() {
            anyhow::bail!("Unable to spawn empty command: not found");
        }
        let exe_path = Path::new(exe);
        let check_direct = |target: &Path| -> anyhow::Result<OsString> {
            if target.is_dir() {
                anyhow::bail!("Unable to spawn {} because it is a directory", target.display());
            }
            match access_ok(target, libc::X_OK) {
                Ok(()) => Ok(target.as_os_str().to_os_string()),
                Err(err) if access_ok(target, libc::F_OK).is_ok() => {
                    anyhow::bail!("Unable to spawn {} because it is not executable ({err})", target.display());
                }
                Err(err) => {
                    anyhow::bail!("Unable to spawn {} because it does not exist ({err})", target.display());
                }
            }
        };

        if exe_path.is_absolute() {
            return check_direct(exe_path);
        }

        let is_relative_path = exe.as_bytes().contains(&b'/')
            || matches!(exe_path.components().next(), Some(Component::CurDir | Component::ParentDir));
        if is_relative_path {
            return check_direct(&Path::new(cwd).join(exe_path));
        }

        if let Some(path) = path_env {
            for entry in std::env::split_paths(path) {
                let candidate = Path::new(cwd).join(&entry).join(exe_path);
                if !candidate.is_dir() && access_ok(&candidate, libc::X_OK).is_ok() {
                    return Ok(candidate.into_os_string());
                }
            }
            anyhow::bail!("Unable to spawn {}: command not found in PATH", exe_path.display());
        }

        anyhow::bail!("Unable to spawn {}: PATH is unset (not found)", exe_path.display());
    }
}

/// ConPTY, the console API behind every PTY on Windows, first shipped in Windows 10 1809.
const CONPTY_MIN_BUILD: u32 = 17763;

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn conpty_supported(build: u32) -> bool {
    build >= CONPTY_MIN_BUILD
}

#[cfg(test)]
mod requirement {
    #[test]
    fn conpty_needs_windows_10_1809() {
        assert!(!super::conpty_supported(16299));
        assert!(super::conpty_supported(17763));
        assert!(super::conpty_supported(26100));
    }
}

#[cfg(windows)]
mod windows {
    use std::fs;
    use std::io::{self, Write};
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicU64, Ordering};
    use windows_sys::Win32::Foundation::FreeLibrary;
    use windows_sys::Win32::System::LibraryLoader::{
        GetProcAddress, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
    };

    const VERSION: &str = "1.25.260930003";
    #[cfg(target_arch = "x86_64")]
    const RUNTIME: (&str, &[u8], &[u8]) = (
        "x64",
        include_bytes!("../resources/conpty/x64/conpty.dll"),
        include_bytes!("../resources/conpty/x64/OpenConsole.exe"),
    );
    #[cfg(target_arch = "aarch64")]
    const RUNTIME: (&str, &[u8], &[u8]) = (
        "arm64",
        include_bytes!("../resources/conpty/arm64/conpty.dll"),
        include_bytes!("../resources/conpty/arm64/OpenConsole.exe"),
    );
    #[cfg(target_arch = "x86")]
    const RUNTIME: (&str, &[u8], &[u8]) = (
        "x86",
        include_bytes!("../resources/conpty/x86/conpty.dll"),
        include_bytes!("../resources/conpty/x86/OpenConsole.exe"),
    );

    /// A Windows without ConPTY: opening a PTY reports the requirement, where portable-pty would
    /// panic looking the API up in kernel32.
    pub(super) struct Unsupported(pub(super) u32);

    impl portable_pty::PtySystem for Unsupported {
        fn openpty(&self, _: portable_pty::PtySize) -> anyhow::Result<portable_pty::PtyPair> {
            anyhow::bail!(
                "terminals need Windows 10 version 1809 (build {}) or later; this system is build {}",
                super::CONPTY_MIN_BUILD,
                self.0
            )
        }
    }

    pub(super) fn initialize() -> bool {
        static BUNDLED: OnceLock<bool> = OnceLock::new();
        *BUNDLED.get_or_init(|| {
            if !crate::platform::windows_build_number().is_some_and(|build| build >= 19041) {
                return false;
            }
            match load() {
                Ok(()) => true,
                Err(error) => {
                    tracing::warn!(%error, "bundled ConPTY unavailable; using the system terminal backend");
                    false
                }
            }
        })
    }

    fn load() -> io::Result<()> {
        let cache = dirs::cache_dir().ok_or_else(|| io::Error::other("no user cache directory"))?;
        let directory = cache.join("OpenIDEA").join("conpty").join(VERSION).join(RUNTIME.0);
        fs::create_dir_all(&directory)?;
        install(&directory.join("LICENSE.txt"), include_bytes!("../resources/conpty/LICENSE"))?;
        install(&directory.join("OpenConsole.exe"), RUNTIME.2)?;
        let library = directory.join("conpty.dll");
        install(&library, RUNTIME.1)?;
        let wide: Vec<u16> = library.as_os_str().encode_wide().chain(Some(0)).collect();
        // portable-pty 0.9 opens conpty.dll by name. Preload our verified absolute path:
        // Windows reuses this module, without adding the project directory to DLL search.
        // SAFETY: the path is terminated and the module is retained for the process lifetime.
        let module = unsafe {
            LoadLibraryExW(
                wide.as_ptr(),
                std::ptr::null_mut(),
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        };
        if module.is_null() {
            return Err(io::Error::last_os_error());
        }
        for name in [c"CreatePseudoConsole", c"ResizePseudoConsole", c"ClosePseudoConsole"] {
            // SAFETY: `module` is loaded and each name is a terminated export name.
            if unsafe { GetProcAddress(module, name.as_ptr().cast()) }.is_none() {
                // SAFETY: no PTY uses this rejected module yet; release our load reference.
                unsafe { FreeLibrary(module) };
                return Err(io::Error::other("bundled ConPTY lacks the portable-pty exports"));
            }
        }
        // Keep this reference for the process lifetime, including between PTY sessions.
        tracing::info!(path = %library.display(), version = VERSION, "loaded bundled ConPTY");
        Ok(())
    }

    fn install(path: &Path, data: &[u8]) -> io::Result<()> {
        if fs::read(path).is_ok_and(|existing| existing == data) {
            return Ok(());
        }
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let pending =
            path.with_extension(format!("{}-{}.tmp", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        let result = (|| {
            let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&pending)?;
            file.write_all(data)?;
            file.sync_all()?;
            drop(file);
            match fs::rename(&pending, path) {
                Ok(()) => Ok(()),
                Err(_) if fs::read(path).is_ok_and(|existing| existing == data) => Ok(()),
                Err(error) => Err(error),
            }
        })();
        let _ = fs::remove_file(pending);
        result
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn installs_atomically_and_repairs_incomplete_files() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("conpty.dll");
            fs::write(&path, b"partial").unwrap();
            std::thread::scope(|scope| {
                for _ in 0..8 {
                    let path = &path;
                    scope.spawn(move || install(path, b"complete runtime").unwrap());
                }
            });
            assert_eq!(fs::read(&path).unwrap(), b"complete runtime");
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        }

        #[test]
        fn loads_the_bundled_backend() {
            assert!(initialize());
        }

        #[test]
        fn conpty_output_child() {
            if std::env::var_os("OPENIDEA_CONPTY_TEST_CHILD").is_none() {
                return;
            }
            use windows_sys::Win32::System::Console::{
                ENABLE_VIRTUAL_TERMINAL_PROCESSING, GetConsoleMode, GetStdHandle, STD_OUTPUT_HANDLE, SetConsoleMode,
            };
            // SAFETY: the inherited console output handle and a local writable mode word.
            unsafe {
                let output = GetStdHandle(STD_OUTPUT_HANDLE);
                let mut mode = 0;
                assert_ne!(GetConsoleMode(output, &mut mode), 0);
                assert_ne!(SetConsoleMode(output, mode | ENABLE_VIRTUAL_TERMINAL_PROCESSING), 0);
            }
            std::io::stdout()
                .write_all(b"\x1b[?1049h\x1b[2J\x1b[HWorking (3m 19s)\x1b[1;1H\x1b[2KWorking (2m 59s)\x1b[?1049l\r\nVT_DONE\r\n")
                .unwrap();
            std::io::stdout().flush().unwrap();
        }

        #[test]
        fn conpty_preserves_alternate_screen_transitions() {
            use std::io::Read;
            use std::sync::mpsc;
            use std::time::{Duration, Instant};
            let pair = super::super::native_pty_system().openpty(portable_pty::PtySize::default()).unwrap();
            let mut reader = pair.master.try_clone_reader().unwrap();
            let mut writer = pair.master.take_writer().unwrap();
            let mut command = portable_pty::CommandBuilder::new(std::env::current_exe().unwrap());
            command.args(["--exact", "pty::windows::tests::conpty_output_child", "--nocapture"]);
            command.env("OPENIDEA_CONPTY_TEST_CHILD", "1");
            let mut child = pair.slave.spawn_command(command).unwrap();
            drop(pair.slave);
            let (tx, rx) = mpsc::channel();
            let reading = std::thread::spawn(move || {
                let mut bytes = [0; 4096];
                while let Ok(count) = reader.read(&mut bytes) {
                    if count == 0 || tx.send(bytes[..count].to_vec()).is_err() {
                        break;
                    }
                }
            });
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut output = Vec::new();
            let mut cursor_replied = false;
            while Instant::now() < deadline {
                if let Ok(bytes) = rx.recv_timeout(Duration::from_millis(50)) {
                    output.extend_from_slice(&bytes);
                    if !cursor_replied && output.windows(4).any(|s| s == b"\x1b[6n") {
                        writer.write_all(b"\x1b[1;1R").unwrap();
                        cursor_replied = true;
                    }
                    if output.windows(7).any(|s| s == b"VT_DONE") {
                        break;
                    }
                }
            }
            let _ = child.kill();
            let _ = child.wait();
            drop(writer);
            drop(pair.master);
            reading.join().unwrap();
            let output = String::from_utf8_lossy(&output);
            assert!(output.contains("\x1b[?1049h"), "alternate screen entry missing: {output:?}");
            assert!(output.contains("\x1b[?1049l"), "alternate screen exit missing: {output:?}");
        }
    }
}

/// The embedded runtime is the pinned NuGet package's files (`resources/conpty/README.md`).
#[cfg(test)]
mod checksums {
    use sha2::{Digest, Sha256};

    const FILES: [(&str, &[u8], &str); 6] = [
        (
            "arm64/conpty.dll",
            include_bytes!("../resources/conpty/arm64/conpty.dll"),
            "151a02355227710c20c9f8f1eaf68ac4668aa09cdc921adc7ec661804d8eb1bf",
        ),
        (
            "arm64/OpenConsole.exe",
            include_bytes!("../resources/conpty/arm64/OpenConsole.exe"),
            "4313825a3ba634d113cc6ed3bc8ce735e3c19d360cecd985794787479469f91f",
        ),
        (
            "x64/conpty.dll",
            include_bytes!("../resources/conpty/x64/conpty.dll"),
            "feeef341d891643c62d30b6b07800bc70f0bc148f44cb8c3bee84aa557ae805a",
        ),
        (
            "x64/OpenConsole.exe",
            include_bytes!("../resources/conpty/x64/OpenConsole.exe"),
            "3d66b23d0a71bb8eed2b77edc8b9df9bf54ce6c8fb74c863a30e760997f80586",
        ),
        (
            "x86/conpty.dll",
            include_bytes!("../resources/conpty/x86/conpty.dll"),
            "d145f621bf64a9da3b7395587ddef9831ca404805d8987ec8c9903d0c4603d93",
        ),
        (
            "x86/OpenConsole.exe",
            include_bytes!("../resources/conpty/x86/OpenConsole.exe"),
            "e3e475547d57da0689dc9fc5e0101d10390e2a4719a6eb5dcad569f6cb33c1a3",
        ),
    ];

    #[test]
    fn embedded_runtime_matches_the_pinned_package() {
        for (name, bytes, expected) in FILES {
            let actual: String = Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect();
            assert_eq!(actual, expected, "{name}");
        }
    }
}
