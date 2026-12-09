//! Which process wrote a logcat line: `adb logcat` prints only the PID, while the
//! Logcat filters (`package:`, `process:`) need the process name, and an app's PID
//! changes every time it crashes, restarts or is reinstalled.
//!
//! A device's `ps` gives the names of the running processes. ActivityManager logs
//! every app process it starts and loses, so a restarted app is known from its first
//! line on; a PID that is still unknown (a native daemon started since, a line the
//! log buffer dropped) re-reads `ps`, at most every [`REPOLL`].

use crate::model::LogcatLine;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// How often an unknown PID may re-read `ps`: a process that has already exited
/// stays unknown, and its lines must not run `ps` once each.
const REPOLL: Duration = Duration::from_secs(2);

/// What `ps` calls a process forked from the zygote before it becomes an app.
const UNSPECIALIZED: [&str; 5] = ["<pre-initialized>", "zygote", "zygote64", "usap32", "usap64"];

/// The `pid → process name` map of one device's log stream.
#[derive(Default)]
pub(crate) struct ProcessNames {
    names: HashMap<i32, String>,
    polled: Option<Instant>,
}

impl ProcessNames {
    /// Learns from ActivityManager's own lines that an app process started or ended.
    pub(crate) fn observe(&mut self, line: &LogcatLine) {
        if line.tag != "ActivityManager" {
            return;
        }
        if let Some((pid, name)) = started(&line.message) {
            self.names.insert(pid, name.to_owned());
        } else if let Some(pid) = ended(&line.message) {
            self.names.remove(&pid);
        }
    }

    /// The name of `pid`; an unknown one reads `poll` (the device's `ps`) when the
    /// last read is older than [`REPOLL`].
    pub(crate) fn name(
        &mut self,
        pid: i32,
        now: Instant,
        poll: impl FnOnce() -> Option<HashMap<i32, String>>,
    ) -> Option<String> {
        if pid <= 0 {
            return None;
        }
        if !self.names.contains_key(&pid) && self.polled.is_none_or(|at| now.duration_since(at) >= REPOLL) {
            self.polled = Some(now);
            if let Some(running) = poll() {
                self.names.extend(running);
            }
        }
        self.names.get(&pid).cloned()
    }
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

    fn am(message: &str) -> LogcatLine {
        parse_line(&format!("12-09 10:00:00.000  1500  1530 I ActivityManager: {message}"))
    }

    fn running(pairs: &[(i32, &str)]) -> Option<HashMap<i32, String>> {
        Some(pairs.iter().map(|(p, n)| (*p, (*n).to_owned())).collect())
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
        let t0 = Instant::now();
        let mut names = ProcessNames::default();
        assert_eq!(names.name(4242, t0, || running(&[(4242, "com.example.app")])).as_deref(), Some("com.example.app"));
        names.observe(&am("Process com.example.app (pid 4242) has died: fg TOP"));
        names.observe(&am("Start proc 4350:com.example.app/u0a123 for activity {com.example.app/.Main}"));
        // Known from ActivityManager: no `ps` needed.
        let fresh = names.name(4350, t0, || panic!("no poll for a started process"));
        assert_eq!(fresh.as_deref(), Some("com.example.app"));
    }

    #[test]
    fn a_reused_pid_takes_the_new_name() {
        let t0 = Instant::now();
        let mut names = ProcessNames::default();
        names.name(4242, t0, || running(&[(4242, "com.example.app")]));
        names.observe(&am("Start proc 4242:com.other.app/u0a200 for broadcast {com.other.app/.Receiver}"));
        assert_eq!(names.name(4242, t0, || None).as_deref(), Some("com.other.app"));
        // Without ActivityManager's line: the old name is dropped on death, and `ps` names the new owner.
        names.observe(&am("Process com.other.app (pid 4242) has died: cch"));
        let later = t0 + REPOLL;
        assert_eq!(
            names.name(4242, later, || running(&[(4242, "/system/bin/vold")])).as_deref(),
            Some("/system/bin/vold")
        );
    }

    #[test]
    fn unknown_pids_poll_at_most_every_repoll() {
        let t0 = Instant::now();
        let mut names = ProcessNames::default();
        let mut polls = 0;
        assert_eq!(
            names.name(7000, t0, || {
                polls += 1;
                running(&[])
            }),
            None
        );
        assert_eq!(
            names.name(7000, t0 + Duration::from_millis(500), || {
                polls += 1;
                running(&[])
            }),
            None
        );
        assert_eq!(polls, 1, "throttled");
        let late = names.name(7000, t0 + REPOLL, || {
            polls += 1;
            running(&[(7000, "com.example.app")])
        });
        assert_eq!((polls, late.as_deref()), (2, Some("com.example.app")));
        // Lines outside the message format carry no PID.
        assert_eq!(names.name(0, t0 + REPOLL * 2, || panic!("no poll for pid 0")), None);
    }

    #[test]
    fn only_activity_manager_lines_teach() {
        let mut names = ProcessNames::default();
        names.observe(&parse_line("12-09 10:00:00.000  4242  4242 I MyApp: Start proc 9:fake/u0a1 for x"));
        assert_eq!(names.name(9, Instant::now(), || None), None);
    }
}
