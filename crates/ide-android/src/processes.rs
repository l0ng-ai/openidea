//! Which process wrote a logcat line: `adb logcat` prints only the PID, while the
//! Logcat filters (`package:`, `process:`) need the process name, and an app's PID
//! changes every time it crashes, restarts or is reinstalled.
//!
//! A device's `ps` gives the names of the running processes. ActivityManager logs
//! every app process it starts and loses, so a restarted app is known from its first
//! line on. `ps` is read again in the background, every [`PERIODIC`] and soon after a
//! line comes from an unknown PID, and each read replaces the map: a PID reused
//! without a death line (low-memory kills, a dropped buffer, a native process) takes
//! its new name at the next read.

use crate::model::LogcatLine;
use std::collections::HashMap;
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, TryRecvError, sync_channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

/// How soon after the last read an unknown PID may read `ps` again: a process that
/// has already exited stays unknown, and its lines must not run `ps` once each.
const REPOLL: Duration = Duration::from_secs(2);
/// How often `ps` is read anyway, so reused PIDs are noticed.
const PERIODIC: Duration = Duration::from_secs(10);

/// What `ps` calls a process forked from the zygote before it becomes an app.
const UNSPECIALIZED: [&str; 5] = ["<pre-initialized>", "zygote", "zygote64", "usap32", "usap64"];

/// The `pid → process name` map of one device's log stream.
#[derive(Default)]
pub(crate) struct ProcessNames {
    names: HashMap<i32, String>,
    /// ActivityManager's starts (`Some`) and deaths (`None`), numbered, since the
    /// oldest `ps` read still running: replayed over that read's result.
    events: Vec<(u64, i32, Option<String>)>,
    seq: u64,
}

impl ProcessNames {
    /// Learns from ActivityManager's own lines that an app process started or ended.
    pub(crate) fn observe(&mut self, line: &LogcatLine) {
        if line.tag != "ActivityManager" {
            return;
        }
        let event = if let Some((pid, name)) = started(&line.message) {
            (pid, Some(name.to_owned()))
        } else if let Some(pid) = ended(&line.message) {
            (pid, None)
        } else {
            return;
        };
        self.apply(event.0, event.1.clone());
        self.seq += 1;
        self.events.push((self.seq, event.0, event.1));
    }

    fn apply(&mut self, pid: i32, name: Option<String>) {
        match name {
            Some(name) => self.names.insert(pid, name),
            None => self.names.remove(&pid),
        };
    }

    pub(crate) fn get(&self, pid: i32) -> Option<String> {
        if pid <= 0 { None } else { self.names.get(&pid).cloned() }
    }

    /// Marks the start of a `ps` read: pass the result to [`Self::replace`]. Events from
    /// before it are in what `ps` reads, so they are dropped even if the read fails.
    pub(crate) fn begin_read(&mut self) -> u64 {
        self.events.clear();
        self.seq
    }

    /// Takes a `ps` read started at `since` as the truth, except for what
    /// ActivityManager reported after the read began.
    pub(crate) fn replace(&mut self, running: HashMap<i32, String>, since: u64) {
        self.names = running;
        let later: Vec<_> = self.events.iter().filter(|(seq, ..)| *seq > since).cloned().collect();
        for (_, pid, name) in &later {
            self.apply(*pid, name.clone());
        }
        self.events = later;
    }
}

/// Shared between the log reader, which only looks names up, and the poller.
pub(crate) type SharedNames = Arc<Mutex<ProcessNames>>;

pub(crate) fn lock(names: &SharedNames) -> std::sync::MutexGuard<'_, ProcessNames> {
    names.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Reads `ps` (through `poll`) every `periodic`, and after a request from
/// [`request`], no sooner than `repoll` after the last read. Ends when every sender
/// is dropped (the stream ended), so the log reader never waits for `adb shell`.
pub(crate) fn spawn_poller(
    names: SharedNames,
    poll: impl Fn() -> Option<HashMap<i32, String>> + Send + 'static,
) -> SyncSender<()> {
    // The history tail comes first: name it from a read made before the stream starts.
    let since = lock(&names).begin_read();
    if let Some(running) = poll() {
        lock(&names).replace(running, since);
    }
    spawn_poller_with(names, poll, REPOLL, PERIODIC, Some(Instant::now()))
}

fn spawn_poller_with(
    names: SharedNames,
    poll: impl Fn() -> Option<HashMap<i32, String>> + Send + 'static,
    repoll: Duration,
    periodic: Duration,
    last: Option<Instant>,
) -> SyncSender<()> {
    let (tx, rx) = sync_channel::<()>(1);
    std::thread::spawn(move || run_poller(&names, &poll, &rx, repoll, periodic, last));
    tx
}

fn run_poller(
    names: &SharedNames,
    poll: &dyn Fn() -> Option<HashMap<i32, String>>,
    rx: &Receiver<()>,
    repoll: Duration,
    periodic: Duration,
    mut last: Option<Instant>,
) {
    loop {
        if let Some(at) = last {
            match rx.recv_timeout(periodic) {
                Ok(()) | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            // Requests that came in meanwhile are answered by this read.
            while let Ok(()) = rx.try_recv() {}
            let wait = repoll.saturating_sub(at.elapsed());
            if !wait.is_zero() {
                std::thread::sleep(wait);
            }
        }
        if matches!(rx.try_recv(), Err(TryRecvError::Disconnected)) {
            return;
        }
        let since = lock(names).begin_read();
        last = Some(Instant::now());
        if let Some(running) = poll() {
            lock(names).replace(running, since);
        }
    }
}

/// Asks the poller for an early read; never blocks (a pending request is enough).
pub(crate) fn request(tx: &SyncSender<()>) {
    let _ = tx.try_send(());
}

/// `Start proc 4242:com.example.app:remote/u0a123 for service {…}` (Android 7+) or
/// `Start proc com.example.app for activity …: pid=4242 uid=10052 …` (older).
fn started(message: &str) -> Option<(i32, &str)> {
    let rest = message.strip_prefix("Start proc ")?;
    let first = rest.split_whitespace().next()?;
    if let Some((pid, name)) = first.split_once(':')
        && let Ok(pid) = pid.parse()
    {
        let name = name.split('/').next().unwrap_or(name);
        return (!name.is_empty()).then_some((pid, name));
    }
    let pid = rest.split_whitespace().find_map(|w| w.strip_prefix("pid="))?.parse().ok()?;
    Some((pid, first))
}

/// `Process com.example.app (pid 4242) has died: …` or `Killing 4242:com.example.app/u0a123 (adj 900): …`.
fn ended(message: &str) -> Option<i32> {
    if let Some(rest) = message.strip_prefix("Process ")
        && let Some((_, rest)) = rest.split_once(" (pid ")
        && let Some((pid, tail)) = rest.split_once(')')
        && tail.starts_with(" has died")
    {
        return pid.parse().ok();
    }
    let rest = message.strip_prefix("Killing ")?;
    rest.split_once(':')?.0.parse().ok()
}

/// Parses `ps -A -o PID,NAME` (Android 8+) or the older toolbox `ps`
/// (`USER PID PPID VSIZE RSS WCHAN PC NAME`, a state column more in every row):
/// the PID column is found by the header, the name is the last field.
pub(crate) fn parse_ps(output: &str) -> HashMap<i32, String> {
    let mut lines = output.lines();
    let Some(column) = lines.next().and_then(|h| h.split_whitespace().position(|c| c == "PID")) else {
        return HashMap::new();
    };
    lines
        .filter_map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            let pid = fields.get(column)?.parse().ok()?;
            let name = *fields.last()?;
            (fields.len() > column + 1 && !UNSPECIALIZED.contains(&name)).then(|| (pid, name.to_owned()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::parse_line;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn am(message: &str) -> LogcatLine {
        parse_line(&format!("12-09 10:00:00.000  1500  1530 I ActivityManager: {message}"))
    }

    fn running(pairs: &[(i32, &str)]) -> HashMap<i32, String> {
        pairs.iter().map(|(p, n)| (*p, (*n).to_owned())).collect()
    }

    #[test]
    fn reads_modern_and_toolbox_ps() {
        let modern = "  PID NAME\n    1 init\n 4242 com.example.app\n 4300 com.example.app:remote\n 5000 usap64\n";
        let names = parse_ps(modern);
        assert_eq!(names.get(&4242).map(String::as_str), Some("com.example.app"));
        assert_eq!(names.get(&4300).map(String::as_str), Some("com.example.app:remote"));
        assert_eq!(names.get(&5000), None, "an unspecialized zygote child is not a name yet");
        let toolbox = "USER     PID   PPID  VSIZE  RSS     WCHAN    PC         NAME\n\
                       root      1     0     8904   712   c0123456 0001a2b4 S /init\n\
                       u0_a52    4242  300   1012345 45678 ffffffff 00000000 S com.example.app\n";
        let names = parse_ps(toolbox);
        assert_eq!(names.get(&1).map(String::as_str), Some("/init"));
        assert_eq!(names.get(&4242).map(String::as_str), Some("com.example.app"));
        assert!(parse_ps("").is_empty());
        assert!(parse_ps("/system/bin/sh: ps: not found\n").is_empty());
    }

    #[test]
    fn reads_activity_manager_start_and_end_lines() {
        assert_eq!(
            started("Start proc 4242:com.example.app/u0a123 for pre-top-activity {com.example.app/.Main}"),
            Some((4242, "com.example.app"))
        );
        assert_eq!(
            started("Start proc 4300:com.example.app:remote/u0a123 for service {com.example.app/.Sync}"),
            Some((4300, "com.example.app:remote"))
        );
        assert_eq!(
            started("Start proc com.example.app for activity com.example.app/.Main: pid=4242 uid=10052 gids={}"),
            Some((4242, "com.example.app"))
        );
        assert_eq!(started("Start proc com.example.app for activity"), None);
        assert_eq!(ended("Process com.example.app (pid 4242) has died: fg TOP"), Some(4242));
        assert_eq!(ended("Killing 4242:com.example.app/u0a123 (adj 900): empty #17"), Some(4242));
        assert_eq!(ended("Process com.example.app (pid 4242) is slow"), None);
    }

    #[test]
    fn follows_an_app_across_a_crash_and_restart() {
        let mut names = ProcessNames::default();
        let since = names.begin_read();
        names.replace(running(&[(4242, "com.example.app")]), since);
        assert_eq!(names.get(4242).as_deref(), Some("com.example.app"));
        names.observe(&am("Process com.example.app (pid 4242) has died: fg TOP"));
        names.observe(&am("Start proc 4350:com.example.app/u0a123 for activity {com.example.app/.Main}"));
        // Known from ActivityManager before any `ps` read lists it.
        assert_eq!(names.get(4242), None);
        assert_eq!(names.get(4350).as_deref(), Some("com.example.app"));
        assert_eq!(names.get(0), None, "lines outside the message format carry no PID");
    }

    #[test]
    fn a_reused_pid_without_a_death_line_takes_its_new_name_at_the_next_read() {
        let mut names = ProcessNames::default();
        let since = names.begin_read();
        names.replace(running(&[(4242, "com.example.app"), (1, "init")]), since);
        // The app was killed by lmkd (no ActivityManager line) and a native daemon got its PID.
        let since = names.begin_read();
        names.replace(running(&[(4242, "/system/bin/vold"), (1, "init")]), since);
        assert_eq!(names.get(4242).as_deref(), Some("/system/bin/vold"));
        // A process gone from `ps` is gone from the map.
        let since = names.begin_read();
        names.replace(running(&[(1, "init")]), since);
        assert_eq!(names.get(4242), None);
    }

    #[test]
    fn activity_manager_news_from_during_a_read_wins_over_it() {
        let mut names = ProcessNames::default();
        names.observe(&am("Start proc 4242:com.example.app/u0a123 for activity {com.example.app/.Main}"));
        let since = names.begin_read();
        // While `ps` runs: the app dies, and its PID is reused by another app.
        names.observe(&am("Process com.example.app (pid 4242) has died: cch"));
        names.observe(&am("Start proc 4242:com.other.app/u0a200 for broadcast {com.other.app/.Receiver}"));
        names.observe(&am("Start proc 4400:com.example.app/u0a123 for activity {com.example.app/.Main}"));
        // The read saw the old state.
        names.replace(running(&[(4242, "com.example.app"), (4300, "surfaceflinger")]), since);
        assert_eq!(names.get(4242).as_deref(), Some("com.other.app"));
        assert_eq!(names.get(4400).as_deref(), Some("com.example.app"));
        assert_eq!(names.get(4300).as_deref(), Some("surfaceflinger"));
        // Replayed once: the next read is the truth again.
        let since = names.begin_read();
        names.replace(running(&[(4300, "surfaceflinger")]), since);
        assert_eq!(names.get(4242), None);
    }

    #[test]
    fn a_read_drops_the_events_it_already_covers_even_if_it_fails() {
        let mut names = ProcessNames::default();
        for pid in 1..=100 {
            names.observe(&am(&format!("Start proc {pid}:com.example.app/u0a123 for activity {{x}}")));
            names.begin_read(); // `ps` fails: no replace.
        }
        assert!(names.events.is_empty());
        assert_eq!(names.get(100).as_deref(), Some("com.example.app"));
    }

    #[test]
    fn only_activity_manager_lines_teach() {
        let mut names = ProcessNames::default();
        names.observe(&parse_line("12-09 10:00:00.000  4242  4242 I MyApp: Start proc 9:fake/u0a1 for x"));
        assert_eq!(names.get(9), None);
    }

    fn wait_until(cond: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !cond() {
            assert!(Instant::now() < deadline, "timed out");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn the_poller_reads_at_once_on_request_after_repoll_and_stops_with_the_stream() {
        let names: SharedNames = Arc::default();
        let reads = Arc::new(AtomicUsize::new(0));
        let counter = reads.clone();
        let poll = move || {
            let n = counter.fetch_add(1, Ordering::SeqCst) + 1;
            Some(running(&[(7000 + n as i32, "com.example.app")]))
        };
        let (repoll, periodic) = (Duration::from_millis(50), Duration::from_secs(3600));
        let tx = spawn_poller_with(names.clone(), poll, repoll, periodic, None);
        // The first read happens at once.
        wait_until(|| lock(&names).get(7001).is_some());
        // A burst of requests is one read, no sooner than `repoll` after the last.
        for _ in 0..50 {
            request(&tx);
        }
        wait_until(|| lock(&names).get(7002).is_some());
        std::thread::sleep(repoll * 4);
        assert_eq!(reads.load(Ordering::SeqCst), 2);
        assert_eq!(lock(&names).get(7001), None, "replaced, not extended");
        drop(tx);
        std::thread::sleep(repoll * 2);
        assert_eq!(reads.load(Ordering::SeqCst), 2, "no reads once the stream is gone");
    }

    #[test]
    fn the_poller_reads_periodically() {
        let names: SharedNames = Arc::default();
        let reads = Arc::new(AtomicUsize::new(0));
        let counter = reads.clone();
        let poll = move || {
            counter.fetch_add(1, Ordering::SeqCst);
            Some(HashMap::new())
        };
        let _tx = spawn_poller_with(names, poll, Duration::from_millis(10), Duration::from_millis(30), None);
        wait_until(|| reads.load(Ordering::SeqCst) >= 3);
    }
}
