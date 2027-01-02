//! Logging: stdout (as before) plus a daily-rotated file in the app log dir
//! (`~/Library/Logs/<identifier>` on macOS, `<local data>/<identifier>/logs`
//! elsewhere — the same place as Tauri's `app_log_dir` — or under `OPENIDEA_LOG_DIR`).
//!
//! Timestamps and the rotation date use the machine's local time zone with an
//! explicit offset (`2026-12-24T09:06:12.823321+08:00`), and the file name date
//! is the local date, so lines land in the file a user would look for.

use jiff::Zoned;
use jiff::civil::Date;
use std::fmt::Write as _;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tracing_appender::non_blocking::WorkerGuard;
use tracing_subscriber::fmt::format::Writer;
use tracing_subscriber::fmt::time::FormatTime;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, Layer};

const PREFIX: &str = "openidea";
const SUFFIX: &str = "log";
/// Lines waiting for the log writer thread before new ones are dropped.
const LOG_QUEUE_LINES: usize = 16_384;
/// Dated log files kept on disk (the newest ones; matches the previous retention).
const MAX_LOG_FILES: usize = 7;

static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
static GUARD: Mutex<Option<WorkerGuard>> = Mutex::new(None);

/// A local-time RFC 3339 timestamp with an explicit UTC offset.
struct LocalTimestamp;

impl FormatTime for LocalTimestamp {
    fn format_time(&self, writer: &mut Writer<'_>) -> std::fmt::Result {
        write!(writer, "{}", Zoned::now().strftime("%Y-%m-%dT%H:%M:%S%.6f%:z"))
    }
}

fn filename_for(dir: &Path, date: Date) -> PathBuf {
    dir.join(format!("{PREFIX}.{date}.{SUFFIX}"))
}

/// Dated log files in `dir`, oldest first. Panic records and other files are ignored.
fn dated_logs(dir: &Path) -> Vec<(Date, PathBuf)> {
    let mut logs: Vec<(Date, PathBuf)> = std::fs::read_dir(dir)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let date = name
                .strip_prefix(PREFIX)?
                .strip_prefix('.')?
                .strip_suffix(&format!(".{SUFFIX}"))?
                .parse::<Date>()
                .ok()?;
            Some((date, entry.path()))
        })
        .collect();
    logs.sort();
    logs
}

/// Deletes the oldest dated log files past `keep`.
fn prune_old_logs(dir: &Path, keep: usize) {
    let logs = dated_logs(dir);
    for (_, path) in logs.iter().take(logs.len().saturating_sub(keep)) {
        let _ = std::fs::remove_file(path);
    }
}

/// A daily-rotated file appender keyed by the machine's local date: each write
/// checks the date, and crossing local midnight switches to the new day's file.
struct LocalDailyAppender {
    dir: PathBuf,
    current: Mutex<(Date, std::fs::File)>,
}

impl LocalDailyAppender {
    fn new(dir: &Path) -> std::io::Result<Self> {
        let date = Zoned::now().date();
        let file = std::fs::OpenOptions::new().create(true).append(true).open(filename_for(dir, date))?;
        prune_old_logs(dir, MAX_LOG_FILES);
        Ok(Self { dir: dir.to_path_buf(), current: Mutex::new((date, file)) })
    }
}

impl std::io::Write for LocalDailyAppender {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let mut current = self.current.lock().unwrap_or_else(|e| e.into_inner());
        let date = Zoned::now().date();
        // When the new day's file can't be opened, keep writing to the old one.
        if current.0 != date
            && let Ok(file) = std::fs::OpenOptions::new().create(true).append(true).open(filename_for(&self.dir, date))
        {
            *current = (date, file);
            prune_old_logs(&self.dir, MAX_LOG_FILES);
        }
        current.1.write_all(buf)?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.current.lock().unwrap_or_else(|e| e.into_inner()).1.flush()
    }
}

pub fn log_dir_for(identifier: &str) -> Option<PathBuf> {
    ide_host::data_dirs::log_dir(identifier).map_err(|error| eprintln!("{error}")).ok()
}

fn filter() -> EnvFilter {
    EnvFilter::try_from_default_env().unwrap_or_else(|_| "info,openidea_lib=debug".into())
}

pub fn init(identifier: &str) {
    let stdout = tracing_subscriber::fmt::layer().with_timer(LocalTimestamp).with_filter(filter());
    let _ = tracing_subscriber::registry().with(stdout).with(file_layer(identifier)).try_init();
}

/// For a process whose stdout belongs to the program that started it: one that never reads it
/// would block this process once the pipe is full.
pub fn init_file_only(identifier: &str) {
    let _ = tracing_subscriber::registry().with(file_layer(identifier)).try_init();
}

fn file_layer<S>(identifier: &str) -> Option<impl Layer<S> + use<S>>
where
    S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
{
    log_dir_for(identifier).and_then(|dir| {
        std::fs::create_dir_all(&dir).ok()?;
        let appender = LocalDailyAppender::new(&dir).ok()?;
        // The default queue holds 128 000 lines and is filled when it is created: 4 MB of memory for a
        // backlog the writer thread never builds.
        let (writer, guard) = tracing_appender::non_blocking::NonBlockingBuilder::default()
            .buffered_lines_limit(LOG_QUEUE_LINES)
            .finish(appender);
        GUARD.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(guard);
        log_panics(dir.clone());
        // Each language server's stderr goes beside it (`ide_lsp::server_log`).
        ide_host::set_language_server_log_dir(dir.join("lsp"));
        let _ = LOG_DIR.set(dir);
        Some(
            tracing_subscriber::fmt::layer()
                .with_ansi(false)
                .with_timer(LocalTimestamp)
                .with_writer(writer)
                .with_filter(filter()),
        )
    })
}

/// Writes the queued lines to the file before the process exits; the exit path's own lines
/// would otherwise be lost. Later lines only reach stdout.
pub fn flush_before_exit() {
    drop(GUARD.lock().unwrap_or_else(|e| e.into_inner()).take());
}

/// Panics go to the log file synchronously: the non-blocking writer may not
/// get to them before a panic that aborts ends the process.
fn log_panics(dir: PathBuf) {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let _ = append(&dir, &panic_record(info));
        default(info);
    }));
}

fn panic_record(info: &std::panic::PanicHookInfo) -> String {
    let mut record = String::new();
    let _ = LocalTimestamp.format_time(&mut Writer::new(&mut record));
    let thread = std::thread::current();
    let _ = write!(
        record,
        " ERROR panic: thread '{}' {info}\n{}\n",
        thread.name().unwrap_or("<unnamed>"),
        std::backtrace::Backtrace::force_capture()
    );
    record
}

fn append(dir: &Path, record: &str) -> std::io::Result<()> {
    let path = latest_log(dir).unwrap_or_else(|| dir.join(format!("{PREFIX}.panic.{SUFFIX}")));
    std::fs::OpenOptions::new().create(true).append(true).open(path)?.write_all(record.as_bytes())
}

pub fn log_dir() -> Option<&'static Path> {
    LOG_DIR.get().map(PathBuf::as_path)
}

/// The most recently modified log file in `dir`.
pub fn latest_log(dir: &Path) -> Option<PathBuf> {
    std::fs::read_dir(dir)
        .ok()?
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().starts_with(PREFIX))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .max_by_key(|(t, _)| *t)
        .map(|(_, p)| p)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_rfc3339_with_offset(timestamp: &str) {
        let offset = &timestamp[timestamp.len() - 6..];
        let bytes = offset.as_bytes();
        assert!(
            (bytes[0] == b'+' || bytes[0] == b'-')
                && bytes[1].is_ascii_digit()
                && bytes[2].is_ascii_digit()
                && bytes[3] == b':'
                && bytes[4].is_ascii_digit()
                && bytes[5].is_ascii_digit(),
            "timestamp {timestamp} lacks an explicit UTC offset"
        );
        assert!(timestamp.contains('T'), "timestamp {timestamp} is not RFC 3339");
    }

    #[test]
    fn timestamps_carry_an_explicit_offset() {
        let mut timestamp = String::new();
        LocalTimestamp.format_time(&mut Writer::new(&mut timestamp)).unwrap();
        assert_rfc3339_with_offset(&timestamp);
    }

    #[test]
    fn filename_uses_the_date() {
        let date = Zoned::now().date();
        assert_eq!(filename_for(Path::new("/logs"), date), PathBuf::from(format!("/logs/openidea.{date}.log")));
    }

    #[test]
    fn appender_writes_to_the_local_dates_file() {
        let dir = std::env::temp_dir().join(format!("openidea-appender-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut appender = LocalDailyAppender::new(&dir).unwrap();
        appender.write_all(b"hello\n").unwrap();
        let date = Zoned::now().date();
        let path = filename_for(&dir, date);
        let written = std::fs::read_to_string(&path).unwrap();
        assert!(written.ends_with("hello\n"), "{written}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn appender_switches_files_across_local_midnight() {
        let dir = std::env::temp_dir().join(format!("openidea-rotate-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // Simulate yesterday's file being current, then pretend the date moved on:
        // the appender must open the new date's file and keep the old one until pruning.
        let yesterday = Zoned::now().date().yesterday().unwrap();
        let old = std::fs::OpenOptions::new().create(true).append(true).open(filename_for(&dir, yesterday)).unwrap();
        let mut appender = LocalDailyAppender { dir: dir.clone(), current: Mutex::new((yesterday, old)) };
        appender.write_all(b"new day\n").unwrap();
        let today = Zoned::now().date();
        assert!(filename_for(&dir, today).exists(), "today's file was not created");
        assert!(filename_for(&dir, yesterday).exists(), "yesterday's file was pruned early");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn prune_keeps_the_newest_dated_logs_only() {
        let dir = std::env::temp_dir().join(format!("openidea-prune-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for day in 1..=9 {
            std::fs::write(dir.join(format!("openidea.2026-01-{day:02}.log")), "x").unwrap();
        }
        std::fs::write(dir.join("openidea.panic.log"), "x").unwrap();
        std::fs::write(dir.join("other.txt"), "x").unwrap();
        prune_old_logs(&dir, MAX_LOG_FILES);
        let kept = dated_logs(&dir);
        assert_eq!(kept.len(), MAX_LOG_FILES);
        assert_eq!(kept[0].0, "2026-01-03".parse().unwrap());
        assert_eq!(kept[MAX_LOG_FILES - 1].0, "2026-01-09".parse().unwrap());
        assert!(dir.join("openidea.panic.log").exists(), "panic records must be kept");
        assert!(dir.join("other.txt").exists(), "unrelated files must be kept");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn opening_the_log_prunes_old_files() {
        let dir = std::env::temp_dir().join(format!("openidea-start-prune-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for day in 1..=9 {
            std::fs::write(dir.join(format!("openidea.2026-01-{day:02}.log")), "x").unwrap();
        }
        let _appender = LocalDailyAppender::new(&dir).unwrap();
        assert_eq!(dated_logs(&dir).len(), MAX_LOG_FILES);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn dated_logs_ignores_non_dated_files() {
        let dir = std::env::temp_dir().join(format!("openidea-dated-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("openidea.2026-01-01.log"), "x").unwrap();
        std::fs::write(dir.join("openidea.panic.log"), "x").unwrap();
        std::fs::write(dir.join("openidea.log"), "x").unwrap();
        std::fs::write(dir.join("openidea.not-a-date.log"), "x").unwrap();
        assert_eq!(dated_logs(&dir).len(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn latest_log_picks_newest_matching_file() {
        let dir = std::env::temp_dir().join(format!("openidea-log-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("other.txt"), "x").unwrap();
        assert_eq!(latest_log(&dir), None);
        std::fs::write(dir.join("openidea.2026-01-01.log"), "x").unwrap();
        assert_eq!(latest_log(&dir), Some(dir.join("openidea.2026-01-01.log")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn panic_record_names_thread_location_and_message() {
        let dir = std::env::temp_dir().join(format!("openidea-panic-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("openidea.2026-01-01.log"), "earlier\n").unwrap();
        let record = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let sink = record.clone();
        let default = std::panic::take_hook();
        // The hook is the whole process's: another test may panic on purpose meanwhile.
        std::panic::set_hook(Box::new(move |info| {
            if std::thread::current().name() == Some("worker") {
                *sink.lock().unwrap() = panic_record(info);
            }
        }));
        let _ = std::thread::Builder::new().name("worker".into()).spawn(|| panic!("boom")).unwrap().join();
        std::panic::set_hook(default);
        let record = record.lock().unwrap().clone();
        let location = format!("ERROR panic: thread 'worker' panicked at {}:", file!());
        assert!(record.contains(&location), "{record}");
        assert!(record.contains("boom"), "{record}");
        append(&dir, &record).unwrap();
        let log = std::fs::read_to_string(dir.join("openidea.2026-01-01.log")).unwrap();
        assert!(log.starts_with("earlier\n") && log.ends_with(&record));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn log_dir_is_per_identifier() {
        let d = log_dir_for("com.example.x").unwrap();
        assert!(d.to_string_lossy().contains("com.example.x"));
    }
}
