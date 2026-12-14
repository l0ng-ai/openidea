//! Switches a debuggee's pseudo-console to UTF-8 before the program starts on it.
//!
//! `chcp` empties the console's screen and ConPTY repaints it blank. A program started in the
//! same command could have its first lines painted above that screenful of blank lines, so
//! `chcp` runs on its own and everything it makes the console write is dropped.

use std::io::Read;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use portable_pty::{CommandBuilder, SlavePty};

/// The repaint has arrived once the terminal is silent this long.
const QUIET: Duration = Duration::from_millis(150);
const LIMIT: Duration = Duration::from_secs(5);

/// Whether the JVM's arguments leave its standard streams in UTF-8. A user who chose another
/// encoding relies on the console staying in the system code page.
pub(crate) fn writes_utf8(argv: &[String]) -> bool {
    ["-Dstdout.encoding=", "-Dstderr.encoding=", "-Dsun.stdout.encoding=", "-Dsun.stderr.encoding="].iter().all(
        |option| {
            // The last occurrence wins, as it does for the JVM.
            let chosen = argv.iter().rev().find_map(|a| a.strip_prefix(option));
            chosen.is_none_or(|v| v.eq_ignore_ascii_case("utf-8") || v.eq_ignore_ascii_case("utf8"))
        },
    )
}

#[derive(Clone)]
pub(crate) struct Mute {
    on: Arc<AtomicBool>,
    last_read: Arc<Mutex<Instant>>,
}

impl Mute {
    pub(crate) fn new() -> Self {
        Self { on: Arc::new(AtomicBool::new(true)), last_read: Arc::new(Mutex::new(Instant::now())) }
    }

    /// `inner`, with what it reads while muted dropped, except cursor position queries:
    /// ConPTY starts nothing before its query is answered.
    pub(crate) fn reader<R: Read>(&self, inner: R) -> Muted<R> {
        Muted { inner, mute: self.clone() }
    }

    /// Runs `chcp 65001` on `slave`, then unmutes. The terminal must be being read meanwhile.
    pub(crate) fn switch_to_utf8(&self, slave: &dyn SlavePty) {
        let mut chcp = CommandBuilder::new("chcp.com");
        chcp.arg("65001");
        match slave.spawn_command(chcp) {
            Ok(mut child) => {
                let start = Instant::now();
                while matches!(child.try_wait(), Ok(None)) && start.elapsed() < LIMIT {
                    std::thread::sleep(Duration::from_millis(10));
                }
                *self.last_read.lock() = Instant::now();
                while self.last_read.lock().elapsed() < QUIET && start.elapsed() < LIMIT {
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
            Err(e) => tracing::warn!("debug terminal: chcp 65001: {e}"),
        }
        self.on.store(false, Ordering::Release);
    }
}

pub(crate) struct Muted<R> {
    inner: R,
    mute: Mute,
}

impl<R: Read> Read for Muted<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        const QUERY: &[u8] = b"\x1b[6n";
        loop {
            let n = self.inner.read(buf)?;
            if n == 0 || !self.mute.on.load(Ordering::Acquire) {
                return Ok(n);
            }
            *self.mute.last_read.lock() = Instant::now();
            if buf[..n].windows(QUERY.len()).any(|w| w == QUERY) {
                buf[..QUERY.len()].copy_from_slice(QUERY);
                return Ok(QUERY.len());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::io::Read;
    use std::sync::atomic::Ordering;

    struct Chunks(VecDeque<&'static [u8]>);

    impl Read for Chunks {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let Some(chunk) = self.0.pop_front() else { return Ok(0) };
            buf[..chunk.len()].copy_from_slice(chunk);
            Ok(chunk.len())
        }
    }

    #[test]
    fn a_users_own_stream_encoding_keeps_the_system_code_page() {
        let v = |a: &[&str]| a.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        let analyzer = "-Dsun.stdout.encoding=UTF-8";
        assert!(super::writes_utf8(&v(&["java", analyzer, "a.Main"])));
        assert!(super::writes_utf8(&v(&["java", "-Dfile.encoding=GBK", analyzer])));
        assert!(super::writes_utf8(&v(&["java", "-Dsun.stdout.encoding=GBK", "-Dsun.stdout.encoding=utf8"])));
        assert!(!super::writes_utf8(&v(&["java", analyzer, "-Dsun.stdout.encoding=GBK"])));
        assert!(!super::writes_utf8(&v(&["java", analyzer, "-Dstderr.encoding=GBK"])));
    }

    #[test]
    fn a_muted_terminal_passes_only_the_cursor_query_until_unmuted() {
        let mute = super::Mute::new();
        let chunks: [&[u8]; 2] = [b"\x1b[6n\x1b[?9001h", b"\x1b[?25l\x1b[K\r\n\x1b[H"];
        let mut reader = mute.reader(Chunks(chunks.into()));
        let mut buf = [0u8; 64];
        let n = reader.read(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"\x1b[6n");
        // The repaint is dropped, so the next thing read is the end of the stream.
        assert_eq!(reader.read(&mut buf).unwrap(), 0);

        let mut reader = mute.reader(Chunks([b"FIRST\r\n".as_slice()].into()));
        mute.on.store(false, Ordering::Release);
        let n = reader.read(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"FIRST\r\n");
    }

    /// Against a real ConPTY: nothing of the switch reaches the console, and no screenful of
    /// blank lines lands between or after the program's first lines.
    #[cfg(windows)]
    #[test]
    fn the_programs_first_lines_are_not_separated_by_the_switch() {
        use std::io::Write;
        let pair = portable_pty::native_pty_system()
            .openpty(portable_pty::PtySize { rows: 24, cols: 200, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        let mute = super::Mute::new();
        let mut reader = mute.reader(pair.master.try_clone_reader().unwrap());
        let mut writer = pair.master.take_writer().unwrap();
        let (send, output) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n @ 1..) = reader.read(&mut buf) {
                if buf[..n].windows(4).any(|w| w == b"\x1b[6n") {
                    writer.write_all(b"\x1b[1;1R").unwrap();
                }
                let _ = send.send(buf[..n].to_vec());
            }
        });
        mute.switch_to_utf8(&*pair.slave);
        let mut cmd = portable_pty::CommandBuilder::new("cmd.exe");
        cmd.args(["/D", "/C", "echo", "FIRST&", "echo", "SECOND"]);
        pair.slave.spawn_command(cmd).unwrap().wait().unwrap();
        let mut text = Vec::new();
        while let Ok(chunk) = output.recv_timeout(std::time::Duration::from_secs(1)) {
            text.extend(chunk);
        }
        let text = String::from_utf8_lossy(&text);
        println!("{text:?}");
        let (first, second) = (text.find("FIRST").expect("first line"), text.find("SECOND").expect("second line"));
        assert!(text[first..second].matches('\n').count() <= 1, "{text:?}");
        assert!(text[..first].matches('\n').count() <= 1, "{text:?}");
        assert!(!text.contains(&" ".repeat(40)), "{text:?}");
    }
}
