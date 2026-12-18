//! Each language server's stderr, appended to `<dir>/<server>.log` (the app sets `dir`,
//! beside its own log): the in-memory tail only shows in a crash excerpt, and users asked
//! about a server's behaviour had no log to attach. Each start writes a line naming the time
//! and the project; a file past [`MAX_BYTES`] is moved to `<server>.log.old` at the next start.

use parking_lot::Mutex;
use std::fs::{File, OpenOptions};
use std::io::{LineWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const MAX_BYTES: u64 = 5 << 20;

static DIR: OnceLock<PathBuf> = OnceLock::new();

/// Where the servers' logs go, for the life of the process; until set, they go nowhere.
pub fn set_server_log_dir(dir: PathBuf) {
    let _ = DIR.set(dir);
}

/// One server run's log.
pub(crate) struct ServerLog(Mutex<Writer>);

struct Writer {
    path: PathBuf,
    file: LineWriter<File>,
    /// The file's length, so a long session moves it aside too.
    len: u64,
}

impl ServerLog {
    /// The log of `server` starting in `root`, in the directory the app set.
    pub fn open(server: &str, root: &Path) -> Option<Self> {
        Self::open_in(DIR.get()?, server, root)
    }

    pub fn open_in(dir: &Path, server: &str, root: &Path) -> Option<Self> {
        let open = || -> std::io::Result<Self> {
            std::fs::create_dir_all(dir)?;
            let name: String =
                server.chars().map(|c| if c.is_alphanumeric() || "-_.".contains(c) { c } else { '_' }).collect();
            let mut w = Writer::open(dir.join(format!("{name}.log")))?;
            w.write(&format!(
                "=== {} {server} started in {}",
                jiff::Timestamp::now().strftime("%Y-%m-%d %H:%M:%SZ"),
                root.display()
            ));
            Ok(Self(Mutex::new(w)))
        };
        open().map_err(|e| tracing::debug!("{server}: no server log: {e}")).ok()
    }

    pub fn line(&self, line: &str) {
        self.0.lock().write(&ide_core::output_encoding::strip_ansi(line));
    }
}

impl Writer {
    /// Opens `path` for appending, moving it to `<path>.old` first once it is past [`MAX_BYTES`].
    fn open(path: PathBuf) -> std::io::Result<Self> {
        if std::fs::metadata(&path).is_ok_and(|m| m.len() > MAX_BYTES) {
            // Another window running the same server may hold it open: keep appending then.
            let mut old = path.clone().into_os_string();
            old.push(".old");
            let _ = std::fs::rename(&path, old);
        }
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let len = file.metadata().map_or(0, |m| m.len());
        Ok(Self { path, file: LineWriter::new(file), len })
    }

    fn write(&mut self, line: &str) {
        if self.len > MAX_BYTES
            && let Ok(next) = Self::open(self.path.clone())
        {
            *self = next;
        }
        if writeln!(self.file, "{line}").is_ok() {
            self.len += line.len() as u64 + 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stderr_lines_are_appended_after_a_line_per_start() {
        let tmp = tempfile::tempdir().unwrap();
        let log = ServerLog::open_in(tmp.path(), "phoxite", Path::new("/p/shop")).unwrap();
        log.line("\x1b[31mindexing\x1b[0m /p/shop");
        log.line("engine Ready");
        drop(log);
        ServerLog::open_in(tmp.path(), "phoxite", Path::new("/p/shop")).unwrap().line("again");
        let text = std::fs::read_to_string(tmp.path().join("phoxite.log")).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 5, "{text}");
        assert!(lines[0].starts_with("=== ") && lines[0].ends_with(" phoxite started in /p/shop"), "{}", lines[0]);
        assert_eq!(&lines[1..3], ["indexing /p/shop", "engine Ready"]);
        assert!(lines[3].starts_with("=== "));
        assert_eq!(lines[4], "again");
    }

    #[test]
    fn a_large_log_is_moved_aside_at_the_next_start() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("rust-analyzer.log"), vec![b'x'; MAX_BYTES as usize + 1]).unwrap();
        ServerLog::open_in(tmp.path(), "rust-analyzer", Path::new("/p")).unwrap().line("fresh");
        assert_eq!(std::fs::metadata(tmp.path().join("rust-analyzer.log.old")).unwrap().len(), MAX_BYTES + 1);
        assert!(std::fs::read_to_string(tmp.path().join("rust-analyzer.log")).unwrap().ends_with("fresh\n"));
    }

    #[test]
    fn a_server_name_is_a_file_name() {
        let tmp = tempfile::tempdir().unwrap();
        ServerLog::open_in(tmp.path(), "vue/../ts", Path::new("/p")).unwrap();
        assert!(tmp.path().join("vue_.._ts.log").is_file());
    }

    #[test]
    fn a_long_session_moves_the_log_aside_too() {
        let tmp = tempfile::tempdir().unwrap();
        let log = ServerLog::open_in(tmp.path(), "jdtls", Path::new("/p")).unwrap();
        let line = "x".repeat(1023);
        for _ in 0..(MAX_BYTES / 1024 + 1) {
            log.line(&line);
        }
        log.line("after");
        drop(log);
        assert!(std::fs::metadata(tmp.path().join("jdtls.log.old")).unwrap().len() > MAX_BYTES);
        let fresh = std::fs::read_to_string(tmp.path().join("jdtls.log")).unwrap();
        assert!(fresh.ends_with("after\n") && fresh.len() < 2048, "{} bytes", fresh.len());
    }
}
