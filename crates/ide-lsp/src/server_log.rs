//! Each language server's stderr, appended to `<dir>/<server>.log` (the app sets `dir`,
//! beside its own log): the in-memory tail only shows in a crash excerpt, and users asked
//! about a server's behaviour had no log to attach. Each start writes a line naming the time
//! and the project; a file past [`MAX_BYTES`] is moved to `<server>.log.old` at the next start.

use parking_lot::Mutex;
use std::fs::{File, OpenOptions};
use std::io::{LineWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: u64 = 5 << 20;

static DIR: OnceLock<PathBuf> = OnceLock::new();

/// Where the servers' logs go, for the life of the process; until set, they go nowhere.
pub fn set_server_log_dir(dir: PathBuf) {
    let _ = DIR.set(dir);
}

/// One server run's log.
pub(crate) struct ServerLog(Mutex<LineWriter<File>>);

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
            let path = dir.join(format!("{name}.log"));
            if std::fs::metadata(&path).is_ok_and(|m| m.len() > MAX_BYTES) {
                // Another window running the same server may hold it open: keep appending then.
                let _ = std::fs::rename(&path, dir.join(format!("{name}.log.old")));
            }
            let mut file = LineWriter::new(OpenOptions::new().create(true).append(true).open(&path)?);
            writeln!(file, "=== {} {server} started in {}", utc_now(), root.display())?;
            Ok(Self(Mutex::new(file)))
        };
        open().map_err(|e| tracing::debug!("{server}: no server log: {e}")).ok()
    }

    pub fn line(&self, line: &str) {
        let _ = writeln!(self.0.lock(), "{}", ide_core::output_encoding::strip_ansi(line));
    }
}

/// `2026-12-18 12:51:07Z`.
fn utc_now() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let (days, rest) = (secs / 86_400, secs % 86_400);
    let (y, m, d) = civil_from_days(days as i64);
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}Z", rest / 3600, rest % 3600 / 60, rest % 60)
}

/// The date `days` after 1970-01-01 (Howard Hinnant's algorithm).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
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
    fn dates_are_civil() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_805), (2026, 12, 18));
        assert_eq!(civil_from_days(11_016), (2000, 2, 29));
    }
}
