//! Debugging WebViews in a running Android app through Chromium DevTools (CDP):
//! discover the `webview_devtools_remote_<pid>` sockets on the device, forward one to a
//! local port (`adb forward tcp:0 localabstract:…`), and remove that forward on stop.

use crate::process;
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Command;
use std::time::Duration;

const CALL: Duration = Duration::from_secs(15);
const PREFIX: &str = "webview_devtools_remote_";

/// One running app process that exposes a WebView DevTools socket.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidWebViewProcess {
    pub pid: u32,
    /// The app process name (`com.example.app` or `com.example.app:webview`), else `pid <pid>`.
    pub process: String,
    /// The abstract socket name without its leading `@`.
    pub socket: String,
}

fn adb_command(adb: &Path, serial: &str, args: &[&str]) -> Command {
    let mut cmd = Command::new(adb);
    cmd.arg("-s").arg(serial).args(args);
    cmd
}

fn call_shell(adb: &Path, serial: &str, script: &str, cancel: &CancellationToken) -> IdeResult<String> {
    let out = process::run(adb_command(adb, serial, &["shell", script]), CALL, Some(cancel))?;
    if out.success {
        return Ok(out.stdout);
    }
    let said = [out.stderr.trim(), out.stdout.trim()].into_iter().find(|s| !s.is_empty()).unwrap_or("no output");
    Err(IdeError::unavailable(format!("adb shell failed on {serial}: {said}")))
}

fn parse_unix_sockets(text: &str) -> Vec<(String, u32)> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in text.lines() {
        let Some(path) = line.split_whitespace().last() else { continue };
        let name = path.trim_start_matches('@');
        let Some(rest) = name.strip_prefix(PREFIX) else { continue };
        if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(pid) = rest.parse::<u32>() else { continue };
        if pid == 0 || !seen.insert(name.to_owned()) {
            continue;
        }
        out.push((name.to_owned(), pid));
    }
    out.sort_by_key(|(_, pid)| *pid);
    out
}

fn parse_process_table(text: &str) -> HashMap<u32, String> {
    let mut lines = text.lines().filter(|l| !l.trim().is_empty());
    let Some(header) = lines.next() else { return HashMap::new() };
    let cols: Vec<&str> = header.split_whitespace().collect();
    let Some(pid_col) = cols.iter().position(|c| c.eq_ignore_ascii_case("PID")) else {
        return HashMap::new();
    };
    let name_col = cols.len().saturating_sub(1);
    let mut out = HashMap::new();
    for line in lines {
        let fields: Vec<&str> = line.split_whitespace().collect();
        let (Some(pid), Some(name)) = (fields.get(pid_col).and_then(|v| v.parse::<u32>().ok()), fields.get(name_col))
        else {
            continue;
        };
        out.entry(pid).or_insert_with(|| (*name).to_owned());
    }
    out
}

fn process_matches(process: &str, filter: &str) -> bool {
    process == filter || process.strip_prefix(filter).is_some_and(|rest| rest.starts_with(':'))
}

/// The WebView DevTools sockets of `serial`, mapped to their app processes. `filter` matches
/// an application id and its sub-processes (`com.example.app`, `com.example.app:webview`).
pub fn webview_processes_on(
    adb: &Path,
    serial: &str,
    filter: &str,
    cancel: &CancellationToken,
) -> IdeResult<Vec<AndroidWebViewProcess>> {
    let unix = call_shell(adb, serial, "cat /proc/net/unix", cancel)?;
    let sockets = parse_unix_sockets(&unix);
    if sockets.is_empty() {
        return Err(IdeError::unavailable(format!(
            "No debuggable WebView found on {serial}. Run a debuggable app whose code calls \
             WebView.setWebContentsDebuggingEnabled(true) (Android System WebView 113+ enables it \
             automatically for android:debuggable apps) and load a page first."
        )));
    }
    let ps = call_shell(adb, serial, "ps -A -o PID,NAME 2>/dev/null || ps", cancel).unwrap_or_default();
    let names = parse_process_table(&ps);
    let filter = filter.trim();
    let mut out = Vec::new();
    for (socket, pid) in sockets {
        let name = names.get(&pid).cloned().unwrap_or_default();
        if !filter.is_empty() && !process_matches(&name, filter) {
            continue;
        }
        out.push(AndroidWebViewProcess {
            pid,
            process: if name.is_empty() { format!("pid {pid}") } else { name },
            socket,
        });
    }
    if out.is_empty() {
        return Err(IdeError::not_found(format!("No debuggable WebView process matches '{filter}' on {serial}")));
    }
    Ok(out)
}

/// Forwards `socket` to a free port on the adb server's host and returns that port.
pub fn webview_forward_on(adb: &Path, serial: &str, socket: &str, cancel: &CancellationToken) -> IdeResult<u16> {
    if !socket.starts_with(PREFIX)
        || socket.len() > 128
        || !socket.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    {
        return Err(IdeError::invalid(format!("'{socket}' is not a WebView DevTools socket")));
    }
    let target = format!("localabstract:{socket}");
    let mut last = None;
    for _ in 0..3 {
        let out = process::run(adb_command(adb, serial, &["forward", "tcp:0", &target]), CALL, Some(cancel))?;
        if out.success {
            return out
                .stdout
                .trim()
                .parse::<u16>()
                .ok()
                .filter(|port| *port != 0)
                .ok_or_else(|| IdeError::unavailable(format!("adb forward printed no port: {}", out.stdout.trim())));
        }
        let said = [out.stderr.trim(), out.stdout.trim()].into_iter().find(|s| !s.is_empty()).unwrap_or("no output");
        let error = IdeError::unavailable(format!("adb forward failed on {serial}: {said}"));
        if said.contains("bind") || said.contains("in use") {
            last = Some(error);
            continue;
        }
        return Err(error);
    }
    Err(last.unwrap_or_else(|| IdeError::unavailable("adb forward failed")))
}

/// Removes the forward to local port `port`; failures are ignored (a gone device took it along).
pub fn webview_forward_remove_on(adb: &Path, port: u16) {
    let port = format!("tcp:{port}");
    let mut cmd = Command::new(adb);
    cmd.args(["forward", "--remove", &port]);
    let _ = process::run(cmd, CALL, None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_pid_suffixed_webview_sockets_only() {
        let text = "\
Num       RefCount Protocol Flags    Type St Inode Path
0000000000000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_4242
0000000000000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_4242
0000000000000000: 00000002 00000000 00010000 0001 01 12347 @chrome_devtools_remote_99
0000000000000000: 00000002 00000000 00010000 0001 01 12348 @webview_devtools_remote_
0000000000000000: 00000002 00000000 00010000 0001 01 12349 @webview_devtools_remote_77
";
        assert_eq!(
            parse_unix_sockets(text),
            vec![("webview_devtools_remote_77".into(), 77), ("webview_devtools_remote_4242".into(), 4242),]
        );
    }

    #[test]
    fn maps_the_ps_table_by_pid() {
        let text = "\
PID NAME
 100 com.example.app
 101 com.example.app:webview
 102 other
";
        let names = parse_process_table(text);
        assert_eq!(names.get(&100).map(String::as_str), Some("com.example.app"));
        assert_eq!(names.get(&101).map(String::as_str), Some("com.example.app:webview"));
        assert_eq!(names.get(&102).map(String::as_str), Some("other"));
    }

    #[test]
    fn a_filter_matches_the_app_and_its_subprocesses() {
        assert!(process_matches("com.example.app", "com.example.app"));
        assert!(process_matches("com.example.app:webview", "com.example.app"));
        assert!(!process_matches("com.example.other", "com.example.app"));
        assert!(!process_matches("com.example.app", "com.example"));
    }

    #[test]
    fn invalid_sockets_are_not_forwarded() {
        let err = webview_forward_on(Path::new("adb-never-run"), "S", "localabstract:other", &CancellationToken::new())
            .unwrap_err();
        assert!(err.message.contains("not a WebView DevTools socket"), "{}", err.message);
    }
}
