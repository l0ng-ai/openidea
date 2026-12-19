//! Live runtime counters (`dotnet-counters`) and heap snapshots (`dotnet-gcdump`) of a running
//! .NET process, found in a run's process tree.

use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

/// The process the Counters tab or a heap snapshot is about: a Run session's (the .NET program
/// in its process tree) or the program a debug session debugs.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum DotnetTarget {
    Run { run: ide_core::RunId },
    Debug { session: ide_core::DebugSessionId },
}

/// The latest value of each System.Runtime counter the Counters tab shows; `None` until the
/// runtime reported it. Rates are per second.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DotnetCounters {
    pub pid: u32,
    /// Percent of all CPUs.
    pub cpu: Option<f64>,
    pub working_set_mb: Option<f64>,
    pub gc_heap_mb: Option<f64>,
    pub gen0_gcs: Option<f64>,
    pub gen1_gcs: Option<f64>,
    pub gen2_gcs: Option<f64>,
    pub thread_pool_queue: Option<f64>,
    pub thread_pool_threads: Option<f64>,
    pub exceptions: Option<f64>,
}

/// `dotnet-gcdump report` of a captured heap: live objects by type, largest first.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GcHeap {
    pub pid: u32,
    /// The `.gcdump` file, for PerfView or Visual Studio.
    pub file: IpcPath,
    pub bytes: u64,
    pub objects: u64,
    pub types: Vec<GcHeapType>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GcHeapType {
    pub name: String,
    /// The assembly file, e.g. `System.Private.CoreLib.dll`; empty when the report names none.
    pub module: String,
    pub count: u64,
    /// Bytes of one object, as `dotnet-gcdump report` lists them (the type's size from the
    /// first object it saw, so strings and arrays of other lengths differ).
    pub size: u64,
    /// `size` × `count`: exact for fixed-size types, an estimate for strings and arrays.
    pub total: u64,
}

/// .NET processes of the SDK that run next to a `dotnet run` program; never the one to watch.
const SDK_PROCESSES: &[&str] = &["MSBuild", "VBCSCompiler", "dotnet-trace", "dotnet-counters", "dotnet-gcdump"];

/// Whether process `name` (from `ps`, maybe with one `.exe`) is `program`, ignoring case.
fn is_named(name: &str, program: &str) -> bool {
    name.strip_suffix(".exe").unwrap_or(name).eq_ignore_ascii_case(program)
}

fn is_sdk_process(name: &str) -> bool {
    SDK_PROCESSES.iter().any(|s| is_named(name, s))
}

/// The program of a run. `tree` is the run's process, then its descendants, parents before
/// children. The first .NET process below the run's own that is not one of the SDK's is the
/// program: under `dotnet run` or `dotnet-trace` the child, not the SDK or the tracer. Only that
/// one is watched, also when the run starts more .NET processes. With none, the run's own
/// process when it is a .NET program itself.
pub fn pick_process(tree: &[u32], dotnet: &[(u32, String)]) -> Option<u32> {
    let program = |pid: &&u32| dotnet.iter().any(|(p, name)| p == *pid && !is_sdk_process(name));
    tree.iter().skip(1).find(program).or_else(|| tree.first().filter(program)).copied()
}

/// `dotnet-counters ps`: `pid  name  path` per line.
pub fn parse_ps(text: &str) -> Vec<(u32, String)> {
    text.lines()
        .filter_map(|line| {
            let mut it = line.split_whitespace();
            Some((it.next()?.parse().ok()?, it.next()?.to_owned()))
        })
        .collect()
}

/// The .NET processes the diagnostics tools can attach to, by `tool ps` (`dotnet-counters`
/// and `dotnet-gcdump` list them alike).
pub fn dotnet_processes(tool: &Path) -> IdeResult<Vec<(u32, String)>> {
    let name = tool.display();
    let mut attempt = 1;
    loop {
        let mut cmd = Command::new(tool);
        cmd.arg("ps");
        ide_core::process::prepare(&mut cmd);
        let out = cmd.output().map_err(|e| IdeError::internal(format!("Cannot run {name}: {e}")))?;
        if out.status.success() {
            return Ok(parse_ps(&String::from_utf8_lossy(&out.stdout)));
        }
        let stderr = String::from_utf8_lossy(&out.stderr);
        // `ps` reads every process of the session and fails when one exits while it is read.
        if attempt < PS_ATTEMPTS && stderr.contains("Process has exited") {
            attempt += 1;
            continue;
        }
        return Err(IdeError::internal(format!("{name} ps failed: {stderr}")));
    }
}

/// How many times `tool ps` runs when a process exits while it lists them.
const PS_ATTEMPTS: u32 = 3;

/// How long `find_process` waits for `dotnet run` to start the program.
const PROGRAM_START: Duration = Duration::from_secs(15);

/// Whether `pick` may be the SDK of a `dotnet run` that has not started the program yet: the
/// run's own process, the `dotnet` host. A program started directly runs as its apphost.
fn may_be_building(pick: u32, tree: &[u32], dotnet: &[(u32, String)]) -> bool {
    tree.first() == Some(&pick) && dotnet.iter().any(|(p, name)| *p == pick && is_named(name, "dotnet"))
}

/// The .NET program among `root` and its descendants, listed by `tool ps`. With `wait` (a run,
/// not the program a debugger launched), while `dotnet run` still builds, it waits up to
/// [`PROGRAM_START`] for the program before it settles for the host.
pub fn find_process(tool: &Path, root: u32, wait: bool, cancel: &CancellationToken) -> IdeResult<u32> {
    let started = std::time::Instant::now();
    loop {
        if !ide_core::process::process_alive(root) {
            return Err(exited());
        }
        let tree: Vec<u32> = std::iter::once(root).chain(ide_core::process::descendants(root)).collect();
        let dotnet = dotnet_processes(tool)?;
        let pick = pick_process(&tree, &dotnet)
            .ok_or_else(|| IdeError::invalid("No .NET process with diagnostics enabled runs in this session."))?;
        if !wait || !may_be_building(pick, &tree, &dotnet) || started.elapsed() > PROGRAM_START {
            return Ok(pick);
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

fn exited() -> IdeError {
    IdeError::invalid("The process has exited.")
}

/// Bytes kept of an unfinished event or of the header before `[`; an event is a few hundred.
const MAX_PENDING: usize = 64 * 1024;

/// `counters.json` and how far it was read.
pub struct CounterFile {
    path: PathBuf,
    read: u64,
    reader: CounterReader,
}

impl CounterFile {
    pub fn new(path: PathBuf) -> Self {
        Self { path, read: 0, reader: CounterReader::default() }
    }

    /// Feeds what the file grew by; whether a shown counter changed. A file shorter than what
    /// was read is a new one: it is read again from its start.
    pub fn pump(&mut self, values: &mut DotnetCounters) -> bool {
        let Ok(mut file) = std::fs::File::open(&self.path) else { return false };
        if file.metadata().is_ok_and(|m| m.len() < self.read) {
            self.read = 0;
            self.reader = CounterReader::default();
        }
        let mut bytes = Vec::new();
        if file.seek(SeekFrom::Start(self.read)).is_err() || file.read_to_end(&mut bytes).is_err() {
            return false;
        }
        self.read += bytes.len() as u64;
        self.reader.feed(&bytes, values)
    }
}

/// Reads `dotnet-counters collect --format json` as it grows. The tool appends events in
/// batches; the file stays an unterminated JSON array until the session ends.
#[derive(Default)]
pub struct CounterReader {
    buf: Vec<u8>,
    /// Past the `"Events": [` header.
    started: bool,
}

#[derive(Deserialize)]
struct CounterEvent {
    name: String,
    value: f64,
}

impl CounterReader {
    /// Adds bytes the file grew by and applies each complete event to `values`; whether any was.
    pub fn feed(&mut self, bytes: &[u8], values: &mut DotnetCounters) -> bool {
        self.buf.extend_from_slice(bytes);
        let mut at = 0;
        if !self.started {
            let Some(open) = self.buf.iter().position(|&b| b == b'[') else {
                // Not the tool's header: keep only its end, where `[` may still come.
                let excess = self.buf.len().saturating_sub(MAX_PENDING);
                self.buf.drain(..excess);
                return false;
            };
            at = open + 1;
            self.started = true;
        }
        let mut changed = false;
        loop {
            while self.buf.get(at).is_some_and(|b| b.is_ascii_whitespace() || *b == b',') {
                at += 1;
            }
            if at >= self.buf.len() || self.buf[at] == b']' {
                break;
            }
            let mut events = serde_json::Deserializer::from_slice(&self.buf[at..]).into_iter::<CounterEvent>();
            match events.next() {
                Some(Ok(e)) => {
                    changed |= apply(values, &e.name, e.value);
                    at += events.byte_offset();
                }
                // The rest of the event comes with the next batch.
                Some(Err(e)) if e.is_eof() => break,
                // Not an event: skip to the next object rather than stall on it for good.
                _ => match self.buf[at + 1..].iter().position(|&b| b == b'{') {
                    Some(next) => at += next + 1,
                    None => {
                        at = self.buf.len();
                        break;
                    }
                },
            }
        }
        self.buf.drain(..at);
        if self.buf.len() > MAX_PENDING {
            // No event is this long: drop it rather than wait for its end.
            self.buf.clear();
        }
        changed
    }
}

/// Sets the field of the EventCounters display name `name` ("Gen 0 GC Count (Count / 1 sec)").
fn apply(values: &mut DotnetCounters, name: &str, value: f64) -> bool {
    let base = name.split(" (").next().unwrap_or(name).trim();
    let field = match base {
        "CPU Usage" => &mut values.cpu,
        "Working Set" => &mut values.working_set_mb,
        "GC Heap Size" => &mut values.gc_heap_mb,
        "Gen 0 GC Count" => &mut values.gen0_gcs,
        "Gen 1 GC Count" => &mut values.gen1_gcs,
        "Gen 2 GC Count" => &mut values.gen2_gcs,
        "ThreadPool Queue Length" => &mut values.thread_pool_queue,
        "ThreadPool Thread Count" => &mut values.thread_pool_threads,
        "Exception Count" => &mut values.exceptions,
        _ => return false,
    };
    *field = Some(value);
    true
}

/// Arguments of `dotnet-counters collect` for `pid`, writing JSON to `out`. The EventCounters
/// of System.Runtime have the same names on every runtime since .NET Core 3.0.
pub fn counters_args(pid: u32, out: &Path) -> Vec<String> {
    [
        "collect",
        "-p",
        &pid.to_string(),
        "--refresh-interval",
        "1",
        "--format",
        "json",
        "-o",
        &out.to_string_lossy(),
        "--counters",
        "EventCounters\\System.Runtime",
    ]
    .map(str::to_owned)
    .to_vec()
}

const POLL: Duration = Duration::from_millis(250);

/// Watches `pid` with `dotnet-counters` until it exits (`Ok`) or `cancel` fires (`Cancelled`),
/// calling `emit` with the latest values each time the tool writes some.
pub fn monitor(
    counters: &Path,
    pid: u32,
    dir: &Path,
    cancel: &CancellationToken,
    mut emit: impl FnMut(&DotnetCounters),
) -> IdeResult<()> {
    let out = dir.join("counters.json");
    let log = dir.join("dotnet-counters.log");
    let mut child = spawn(counters, &counters_args(pid, &out), dir, &log)?;
    let mut values = DotnetCounters { pid, ..Default::default() };
    let mut file = CounterFile::new(out);
    let mut pump = |values: &mut DotnetCounters| {
        if file.pump(values) {
            emit(values);
        }
    };
    loop {
        if cancel.is_cancelled() {
            ide_core::process::kill_tree(&mut child);
            let _ = child.wait();
            return Err(IdeError::cancelled());
        }
        pump(&mut values);
        if let Some(status) = child.try_wait().map_err(|e| IdeError::internal(e.to_string()))? {
            pump(&mut values);
            // It ends cleanly when the program does; a failure to attach ends it at once.
            return if status.success() { Ok(()) } else { Err(tool_failed("dotnet-counters", &log)) };
        }
        std::thread::sleep(POLL);
    }
}

/// Writes a heap snapshot of `pid` into `dir` and reads its statistics.
pub fn gcdump(gcdump: &Path, pid: u32, dir: &Path, cancel: &CancellationToken) -> IdeResult<GcHeap> {
    let file = dir.join(format!("dotnet-{pid}.gcdump"));
    let log = dir.join("dotnet-gcdump.log");
    let collect = ["collect".into(), "-p".into(), pid.to_string(), "-o".into(), file.to_string_lossy().into_owned()];
    if !wait(spawn(gcdump, &collect, dir, &log)?, cancel)? {
        return Err(if ide_core::process::process_alive(pid) { tool_failed("dotnet-gcdump", &log) } else { exited() });
    }
    let report_file = dir.join("report.txt");
    let report = ["report".into(), file.to_string_lossy().into_owned()];
    if !wait(spawn(gcdump, &report, dir, &report_file)?, cancel)? {
        return Err(tool_failed("dotnet-gcdump report", &report_file));
    }
    let text = std::fs::read_to_string(&report_file).map_err(|e| IdeError::internal(e.to_string()))?;
    let mut heap = parse_report(&text)?;
    heap.pid = pid;
    heap.file = file.into();
    Ok(heap)
}

/// `dotnet-gcdump report`'s heap statistics, largest estimated total first. Its size classes
/// ("System.String (Bytes > 10K)") stay rows of their own: their objects' size differs.
pub fn parse_report(text: &str) -> IdeResult<GcHeap> {
    // Plain integers grouped with commas: `spawn` runs the tool in the invariant culture
    // (`DOTNET_SYSTEM_GLOBALIZATION_INVARIANT`), so no other separator appears.
    let number = |s: &str| {
        let digits = s.replace(',', "");
        digits.parse::<u64>().map_err(|_| IdeError::internal(format!("Unexpected number in the heap report: {s}")))
    };
    // A type row's numbers; any other line (a warning, a summary added later) is skipped.
    let grouped =
        |s: &str| s.starts_with(|c: char| c.is_ascii_digit()) && s.chars().all(|c| c.is_ascii_digit() || c == ',');
    let mut heap = GcHeap { pid: 0, file: PathBuf::new().into(), bytes: 0, objects: 0, types: Vec::new() };
    for line in text.lines() {
        let line = line.trim();
        let mut it = line.splitn(2, char::is_whitespace);
        let (Some(first), Some(rest)) = (it.next(), it.next()) else { continue };
        match rest.trim_start() {
            "GC Heap bytes" => heap.bytes = number(first)?,
            "GC Heap objects" => heap.objects = number(first)?,
            rest => {
                let mut it = rest.splitn(2, char::is_whitespace);
                let (Some(count), Some(ty)) = (it.next(), it.next()) else { continue };
                if !grouped(first) || !grouped(count) {
                    continue;
                }
                let (size, count) = (number(first)?, number(count)?);
                let ty = ty.trim();
                let (name, module) = match ty.rsplit_once("  [") {
                    Some((name, module)) => (name.trim(), module.trim_end_matches(']')),
                    None => (ty, ""),
                };
                let total = size.saturating_mul(count);
                heap.types.push(GcHeapType { name: name.into(), module: module.into(), count, size, total });
            }
        }
    }
    heap.types.sort_by_key(|r| std::cmp::Reverse(r.total));
    Ok(heap)
}

/// `tool args` in `dir`, both output streams into `log`. Invariant culture: the report's
/// numbers then group digits with commas, never with spaces that would split its columns.
fn spawn(tool: &Path, args: &[String], dir: &Path, log: &Path) -> IdeResult<Child> {
    let out = std::fs::File::create(log).map_err(|e| IdeError::internal(e.to_string()))?;
    let err = out.try_clone().map_err(|e| IdeError::internal(e.to_string()))?;
    let mut cmd = Command::new(tool);
    cmd.args(args).current_dir(dir).stdin(Stdio::null()).stdout(out).stderr(err);
    cmd.env("DOTNET_SYSTEM_GLOBALIZATION_INVARIANT", "1");
    ide_core::process::prepare(&mut cmd);
    cmd.spawn().map_err(|e| IdeError::internal(format!("Cannot run {}: {e}", tool.display())))
}

/// Whether `child` succeeded; a cancelled one is killed and ends the request.
fn wait(mut child: Child, cancel: &CancellationToken) -> IdeResult<bool> {
    loop {
        if cancel.is_cancelled() {
            ide_core::process::kill_tree(&mut child);
            let _ = child.wait();
            return Err(IdeError::cancelled());
        }
        if let Some(status) = child.try_wait().map_err(|e| IdeError::internal(e.to_string()))? {
            return Ok(status.success());
        }
        std::thread::sleep(POLL);
    }
}

fn tool_failed(tool: &str, log: &Path) -> IdeError {
    let text = std::fs::read_to_string(log).unwrap_or_default();
    // The first lines say why; the rest is a stack trace.
    let why: Vec<&str> =
        text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with("at ")).take(3).collect();
    IdeError::internal(format!("{tool} failed: {}", why.join(" ")))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fake `dotnet-counters` that fails its first `failures` runs of `ps` with `message`.
    #[cfg(unix)]
    fn flaky_tool(dir: &Path, failures: u32, message: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let tool = dir.join("dotnet-counters");
        let count = dir.join("count");
        let script = format!(
            "#!/bin/sh\nn=$(cat '{c}' 2>/dev/null || echo 0)\necho $((n + 1)) > '{c}'\nif [ \"$n\" -lt {failures} ]; then echo '{message}' >&2; exit 1; fi\necho '  42 MyApp /bin/MyApp'\n",
            c = count.display()
        );
        std::fs::write(&tool, script).unwrap();
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        tool
    }

    #[cfg(unix)]
    #[test]
    fn ps_is_run_again_when_a_process_exits_while_it_lists_them() {
        let dir = tempfile::tempdir().unwrap();
        let race =
            "System.InvalidOperationException: Process has exited, so the requested information is not available.";
        let tool = flaky_tool(dir.path(), 2, race);
        assert_eq!(dotnet_processes(&tool).unwrap(), vec![(42, "MyApp".to_owned())]);

        // It gives up after a few attempts, and other failures are reported at once.
        let dir = tempfile::tempdir().unwrap();
        assert!(dotnet_processes(&flaky_tool(dir.path(), 5, race)).unwrap_err().message.contains("Process has exited"));
        let dir = tempfile::tempdir().unwrap();
        let err = dotnet_processes(&flaky_tool(dir.path(), 1, "boom")).unwrap_err();
        assert!(err.message.contains("boom"), "{}", err.message);
        assert_eq!(std::fs::read_to_string(dir.path().join("count")).unwrap().trim(), "1");
    }

    #[test]
    fn picks_the_program_below_the_sdk() {
        let dotnet = parse_ps(
            "  10  dotnet        /usr/share/dotnet/dotnet\n  11  MSBuild  /sdk/MSBuild\n  12  Primes  /app/bin/Primes\n",
        );
        // dotnet run (10) → MSBuild node (11), the program (12).
        assert_eq!(pick_process(&[10, 12, 11], &dotnet), Some(12));
        // Before the program starts only the SDK runs.
        assert_eq!(pick_process(&[10, 11], &dotnet), Some(10));
        // A shell running a native program: no .NET process.
        assert_eq!(pick_process(&[20, 21], &dotnet), None);
        let windows =
            parse_ps("  30  dotnet-trace.exe  C:\\tools\\dotnet-trace.exe\n  31  dotnet  C:\\dotnet\\dotnet.exe\n");
        assert_eq!(pick_process(&[30, 31], &windows), Some(31));
        assert_eq!(pick_process(&[30], &windows), None);
    }

    #[test]
    fn picks_the_first_program_child_of_the_run() {
        let dotnet = parse_ps(
            "  10  dotnet  /dotnet\n  12  Shop  /app/Shop\n  13  Worker  /app/Worker\n  14  Child  /app/Child\n",
        );
        // Two .NET children of the run: the first one, not whichever `descendants` lists last.
        assert_eq!(pick_process(&[10, 12, 13], &dotnet), Some(12));
        // A .NET program the program started (14 under 12) is not the program.
        assert_eq!(pick_process(&[10, 12, 14], &dotnet), Some(12));
    }

    #[test]
    fn waits_for_the_program_only_under_a_building_dotnet_host() {
        let dotnet = parse_ps("  10  dotnet  /dotnet\n  11  MSBuild  /sdk/MSBuild\n  20  Shop  /app/Shop\n");
        // `dotnet run` still building: only the host and an MSBuild node.
        assert!(may_be_building(10, &[10, 11], &dotnet));
        // The program runs: no reason to wait.
        assert!(!may_be_building(20, &[10, 20], &dotnet));
        // An apphost started directly, with no children.
        assert!(!may_be_building(20, &[20], &dotnet));
        // An apphost with a native child (a shell) is not the SDK.
        assert!(!may_be_building(20, &[20, 21], &dotnet));
        // `dotnet run` just started, before its build has a process of its own.
        assert!(may_be_building(10, &[10], &dotnet));
        // Names compare as in `is_sdk_process`: ignoring case and one `.exe`.
        let windows = parse_ps("  30  Dotnet.exe  C:\\dotnet\\dotnet.exe\n");
        assert!(may_be_building(30, &[30], &windows));
    }

    #[test]
    fn only_one_exe_suffix_marks_an_sdk_process() {
        let dotnet = parse_ps("  39  dotnet  /dotnet\n  40  MSBuild.exe.exe  C:\\app\\MSBuild.exe.exe\n");
        assert_eq!(pick_process(&[39, 40], &dotnet), Some(40));
    }

    fn event(name: &str, value: f64) -> String {
        format!(
            r#"{{ "timestamp": "2026-12-11T10:52:54+09:00",  "provider": "System.Runtime",  "name": "{name}",  "tags": "",  "counterType": "Metric",  "value": {value} }},"#
        )
    }

    #[test]
    fn reads_events_as_the_file_grows() {
        let mut values = DotnetCounters::default();
        let mut reader = CounterReader::default();
        let head = r#"{ "TargetProcess": "dotnet", "StartTime": "2026-12-11T10:52:52+09:00", "Events": ["#;
        let cpu = event("CPU Usage (%)", 7.5);
        let gen0 = event("Gen 0 GC Count (Count / 1 sec)", 3.0);
        let other = event("Allocation Rate (B / 1 sec)", 8200.0);
        let all = format!("{head}{cpu}{gen0}{other}");
        // Split inside the header and inside the second event.
        let cut = head.len() + cpu.len() + 20;
        assert!(!reader.feed(&all.as_bytes()[..10], &mut values));
        assert!(reader.feed(&all.as_bytes()[10..cut], &mut values));
        assert_eq!((values.cpu, values.gen0_gcs), (Some(7.5), None));
        assert!(reader.feed(&all.as_bytes()[cut..], &mut values));
        assert_eq!(values.gen0_gcs, Some(3.0));
        // An event the tab does not show changes nothing.
        assert!(!reader.feed(other.as_bytes(), &mut values));
        // The end of the session closes the array.
        assert!(reader.feed(format!("{}]}}", event("Exception Count (Count / 1 sec)", 2.0)).as_bytes(), &mut values));
        assert_eq!(values.exceptions, Some(2.0));
        // A broken event is skipped, not waited on.
        let mut reader = CounterReader::default();
        let mut values = DotnetCounters::default();
        assert!(
            reader.feed(format!("{head}{{ \"name\": 1 }},{}", event("Working Set (MB)", 45.0)).as_bytes(), &mut values)
        );
        assert_eq!(values.working_set_mb, Some(45.0));
    }

    #[test]
    fn a_preamble_without_events_does_not_grow_the_buffer() {
        let mut reader = CounterReader::default();
        let mut values = DotnetCounters::default();
        for _ in 0..100 {
            assert!(!reader.feed(&[b'x'; 1024], &mut values));
        }
        assert!(reader.buf.len() <= MAX_PENDING, "{}", reader.buf.len());
        let head = r#"{ "TargetProcess": "dotnet", "Events": ["#;
        assert!(reader.feed(format!("{head}{}", event("CPU Usage (%)", 3.0)).as_bytes(), &mut values));
        assert_eq!(values.cpu, Some(3.0));
    }

    #[test]
    fn a_counters_file_that_shrinks_is_read_again_from_the_start() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("counters.json");
        let head = r#"{ "TargetProcess": "dotnet", "Events": ["#;
        let mut file = CounterFile::new(path.clone());
        let mut values = DotnetCounters::default();
        assert!(!file.pump(&mut values), "no file yet");
        let long =
            format!("{head}{}{}", event("CPU Usage (%)", 1.0), event("Allocation Rate (B / 1 sec)", 1.0).repeat(20));
        std::fs::write(&path, &long).unwrap();
        assert!(file.pump(&mut values));
        assert_eq!(values.cpu, Some(1.0));
        // Replaced by a shorter file: its events still arrive.
        std::fs::write(&path, format!("{head}{}", event("CPU Usage (%)", 2.0))).unwrap();
        assert!(file.pump(&mut values));
        assert_eq!(values.cpu, Some(2.0));
    }

    #[test]
    fn counters_args_name_the_process_and_output() {
        let out = Path::new(r"C:\Users\Dev\AppData\Local\openidea\profiles\3\counters.json");
        let args = counters_args(42, out);
        assert_eq!(args[..3], ["collect", "-p", "42"]);
        assert_eq!(args[args.len() - 1], "EventCounters\\System.Runtime");
        assert!(args.iter().any(|a| a == out.to_str().unwrap()));
    }

    #[test]
    fn parses_the_heap_report() {
        let report = "Warning: the target runtime does not support non-lossy (Block) buffering.\n\
          \x20      247,411  GC Heap bytes\n\
          \x20        3,086  GC Heap objects\n\
          \x20        5,138  Total references\n\
          \n\
          \x20  Object Bytes     Count  Type\n\
          \x20        31,200         1  System.String (Bytes > 10K)  [System.Private.CoreLib.dll]\n\
          \x20         8,184         1  System.Object[] (Bytes > 1K)  [System.Private.CoreLib.dll]\n\
          \x20           640        11  System.Reflection.RuntimeMethodInfo[]  [System.Private.CoreLib.dll]\n\
          \x20         1,000        40  System.String  [System.Private.CoreLib.dll]\n\
          \x20            32   100,000  Shop.Order  [Shop.dll]\n\
          \x20            24         1  [static vars]\n";
        let heap = parse_report(report).unwrap();
        assert_eq!((heap.bytes, heap.objects), (247_411, 3_086));
        let rows: Vec<(&str, u64, u64, u64)> =
            heap.types.iter().map(|t| (t.name.as_str(), t.count, t.size, t.total)).collect();
        assert_eq!(
            rows,
            [
                ("Shop.Order", 100_000, 32, 3_200_000),
                ("System.String", 40, 1_000, 40_000),
                ("System.String (Bytes > 10K)", 1, 31_200, 31_200),
                ("System.Object[] (Bytes > 1K)", 1, 8_184, 8_184),
                ("System.Reflection.RuntimeMethodInfo[]", 11, 640, 7_040),
                ("[static vars]", 1, 24, 24),
            ]
        );
        let order = heap.types.iter().find(|t| t.name == "Shop.Order").unwrap();
        assert_eq!(order.module, "Shop.dll");
        assert_eq!(heap.types.iter().find(|t| t.name == "[static vars]").unwrap().module, "");
        assert!(parse_report("").unwrap().types.is_empty());
        // A line the report may add one day is skipped, not a failed snapshot.
        let extra = format!("{report}   1.5 GB total\n   1.234         5  Odd.Row  [Odd.dll]\n");
        let more = parse_report(&extra).unwrap();
        assert_eq!(more.types.len(), heap.types.len());
        assert_eq!((more.bytes, more.objects), (heap.bytes, heap.objects));
        // A summary the report does have, with a number that is not a grouped integer, fails.
        assert!(parse_report("   1.5  GC Heap bytes\n").is_err());
    }

    #[test]
    fn a_tool_failure_names_the_reason_not_the_stack() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        std::fs::write(&log, "Writing gcdump to 'x'...\n\tFailed to collect gcdump.\n   at Foo.Bar()\n").unwrap();
        let err = tool_failed("dotnet-gcdump", &log);
        assert_eq!(err.message, "dotnet-gcdump failed: Writing gcdump to 'x'... Failed to collect gcdump.");
    }
}
