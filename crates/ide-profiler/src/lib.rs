//! Run with Profiler.
//!
//! [`prepare`] turns a run configuration into the command that runs it under
//! a sampling profiler (or explains which profiler is missing); [`collect`]
//! reads what the run left behind into one call-tree model ([`Profile`]):
//!
//! | runtime | profiler | output |
//! |---|---|---|
//! | Node.js (scripts, npm scripts) | `node --cpu-prof` (via `NODE_OPTIONS`) | `.cpuprofile` JSON |
//! | Python | yappi or cProfile (`python_profile.py`), or `py-spy record --format raw` | pstats, or collapsed stacks |
//! | Python allocations (macOS/Linux) | memray (`python_profile.py`), then `memray transform csv` | CSV |
//! | JVM applications | async-profiler agent (`JAVA_TOOL_OPTIONS`) | collapsed stacks |
//! | JVM applications (Windows, or no async-profiler) | Java Flight Recorder (`-XX:StartFlightRecording`) | `.jfr` recording |
//! | .NET projects | `dotnet-trace collect --format Speedscope` | speedscope JSON |
//! | native / `cargo run` (Linux) | `perf record -g`, then `perf script` | perf script text |
//!
//! Saved snapshots open too: V8 `.cpuprofile` files and cProfile / profile `pstats` files.

pub mod dotnet_diag;
mod formats;
mod jfr;
mod jfr_dump;
mod jvm;
mod live;
mod plan;
mod pstats;
mod tree;

pub use jfr_dump::{JFR_DUMP_TIMEOUT, RunProcess, dump_jfr_before_stop};
pub use live::gc_before_stop;
pub use plan::{DOTNET_TRACE_MIN, dotnet_trace_supported, prepare};

use ide_core::{IdeError, IdeResult, IpcPath};
use ide_run::RunConfig;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, HashMap};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tree::TreeBuilder;

/// What a profile measures.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ProfileMode {
    /// Sampled CPU time.
    #[default]
    Cpu,
    /// Bytes allocated, by allocation stack.
    Allocations,
    /// Objects still alive when the run stopped, by allocation stack.
    LiveObjects,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ProfileFrameKind {
    /// A function; `file` / `line` locate its source.
    #[default]
    Code,
    /// The leaf of an allocation stack: the type that was allocated, not a source line.
    AllocatedType,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProfileFrame {
    pub name: String,
    pub file: Option<IpcPath>,
    /// 0-based.
    pub line: Option<u32>,
    pub kind: ProfileFrameKind,
}

/// A call-tree node; node 0 is the synthetic root (`all`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProfileNode {
    /// Index into [`Profile::frames`].
    pub frame: u32,
    /// Weight of this node and everything it called.
    pub total: f64,
    /// Weight sampled in this node itself.
    pub self_weight: f64,
    /// Indices into [`Profile::nodes`], heaviest first.
    pub children: Vec<u32>,
}

/// Per-function totals (a recursive function's samples count once in `total`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MethodStat {
    pub frame: u32,
    pub self_weight: f64,
    pub total: f64,
    /// Calls, when the profiler counts them (cProfile); sampling profilers don't.
    pub calls: Option<f64>,
    /// Calls that were not recursive (`pstats`' primitive calls).
    pub primitive_calls: Option<f64>,
}

/// What one function spent when called from another, as a call-graph profiler (cProfile)
/// records it. Sampling profilers leave [`Profile::calls`] empty; their callers and callees
/// come from the call tree.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CallEdge {
    /// Index into [`Profile::frames`].
    pub caller: u32,
    pub callee: u32,
    /// Weight spent in the callee itself on these calls.
    pub self_weight: f64,
    /// Weight of these calls, including what the callee called.
    pub total: f64,
    pub calls: f64,
    pub primitive_calls: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    /// `node --cpu-prof`, `yappi`, `cProfile`, `py-spy`, `async-profiler`, `perf`.
    pub profiler: String,
    /// `ms` (time-weighted), `samples` (sample or live-object counts) or `bytes` (allocated).
    pub unit: String,
    pub mode: ProfileMode,
    pub total: f64,
    pub frames: Vec<ProfileFrame>,
    /// Depth-first; `nodes[0]` is the root.
    pub nodes: Vec<ProfileNode>,
    /// Sorted by self weight, heaviest first.
    pub methods: Vec<MethodStat>,
    /// Exact caller → callee totals of a call-graph profile; its call tree is then rebuilt
    /// from them, so below the first level it is an estimate. Empty for sampled profiles.
    pub calls: Vec<CallEdge>,
    /// The threads of a yappi run, busiest first; empty when the profiler does not tell them apart.
    pub threads: Vec<ProfileThread>,
}

/// A thread of a yappi run. Its own profile is `collect`ed with the spec's `thread` set to `id`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProfileThread {
    pub id: u32,
    pub name: String,
    /// Seconds the thread ran (wall clock).
    pub total: f64,
}

/// Where a prepared run's profile will be, and how to read it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ProfileSpec {
    /// Every `*.cpuprofile` in `dir` (one per Node.js process). Processes that
    /// ran no code of `root` (the package manager of an npm script) are left
    /// out when another one did.
    CpuProfiles { dir: IpcPath, root: IpcPath },
    /// A snapshot file the user opened: a V8 `.cpuprofile` (`node --cpu-prof`, Chrome
    /// DevTools, CI), a `pstats` file (cProfile, profile, yappi) or a Java Flight Recorder
    /// `.jfr` recording, told apart by content. Relative source files of a `pstats` file
    /// resolve against `root`, then its directory; a recording's classes map to sources below
    /// `root`. `mode` picks a recording's samples: CPU or allocations; none: CPU, else
    /// allocations when it has no CPU samples. Other snapshots have one kind and ignore it.
    SnapshotFile {
        path: IpcPath,
        root: Option<IpcPath>,
        #[serde(default)]
        mode: Option<ProfileMode>,
    },
    /// What `python_profile.py` wrote in `dir` for a profiled Python run: `profile.pstats`.
    /// Relative source files resolve against `root`. `thread`: a yappi run's thread to show
    /// (`Profile::threads`), else all threads merged.
    PythonRun { profiler: String, dir: IpcPath, root: IpcPath, thread: Option<u32> },
    /// The `memray.bin` capture `python_profile.py` wrote in `dir`, read with
    /// `<python> -m memray transform csv`: what was allocated at the memory peak.
    /// Relative source files resolve against `root`, where the command runs.
    Memray { python: Vec<String>, dir: IpcPath, root: IpcPath, env: BTreeMap<String, String> },
    /// Collapsed-stack files with extension `ext` in `dir`; relative frame files resolve
    /// against `base`. `jvm_root`: map JVM class frames to sources below it. For the
    /// allocation modes the last frame of a JVM stack is the allocated type.
    Folded { profiler: String, dir: IpcPath, ext: String, base: IpcPath, jvm_root: Option<IpcPath>, mode: ProfileMode },
    /// The Java Flight Recorder recordings (`*.jfr`) the JVMs wrote into `dir` when they exited:
    /// the program's, or one per `JavaExec` task of a Gradle build, merged into one profile.
    /// CPU samples, or allocation samples for [`ProfileMode::Allocations`]. Class frames map to
    /// sources below `root`.
    Jfr { dir: IpcPath, root: IpcPath, mode: ProfileMode },
    /// The speedscope JSON `dotnet-trace` wrote: CPU samples of every thread. When the tracer
    /// was ended before it converted (Stop on Windows ends the process tree at once), `tracer`
    /// converts the `.nettrace` beside `file` first.
    Speedscope { file: IpcPath, tracer: Option<String> },
    /// `perf script -i <data>` output.
    Perf { perf: String, data: IpcPath, cwd: IpcPath, env: BTreeMap<String, String> },
}

/// A command line that installs a missing profiler.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProfilerInstall {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<IpcPath>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ProfilePrepared {
    Ready { profiler: String, launch: Box<RunConfig>, spec: ProfileSpec },
    MissingTool { tool: String, message: String, install: Option<ProfilerInstall>, homepage: Option<String> },
    Unsupported { reason: String },
}

fn files_with_ext(dir: &Path, ext: &str) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|it| it.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == ext)).collect())
        .unwrap_or_default();
    out.sort();
    out
}

/// The threads `python_profile.py` listed in `threads.json` (yappi runs), busiest first.
fn threads(dir: &Path) -> Vec<ProfileThread> {
    let Ok(text) = std::fs::read_to_string(dir.join("threads.json")) else { return Vec::new() };
    let mut threads: Vec<ProfileThread> = serde_json::from_str(&text).unwrap_or_default();
    threads.retain(|t| dir.join(format!("thread-{}.pstats", t.id)).is_file());
    threads.sort_by(|a, b| b.total.total_cmp(&a.total).then(a.id.cmp(&b.id)));
    threads
}

/// Converts `<name>.nettrace` into `speedscope` (`<name>.speedscope.json`) with `dotnet-trace convert`.
/// Without a `.nettrace` there is nothing to convert, and `collect` reports the missing trace.
fn convert_nettrace(tracer: &str, speedscope: &Path) -> IdeResult<()> {
    let Some(stem) = speedscope.to_str().and_then(|p| p.strip_suffix(".speedscope.json")) else { return Ok(()) };
    let nettrace = PathBuf::from(format!("{stem}.nettrace"));
    if !nettrace.is_file() {
        return Ok(());
    }
    let out = ide_core::process::prepare(&mut Command::new(tracer))
        .args(["convert", "--format", "Speedscope"])
        .arg(&nettrace)
        .output()
        .map_err(|e| IdeError::unavailable(format!("Cannot run {tracer} to convert the trace: {e}")))?;
    if !speedscope.is_file() {
        let detail = String::from_utf8_lossy(if out.stderr.is_empty() { &out.stdout } else { &out.stderr });
        return Err(IdeError::internal(format!("dotnet-trace could not convert the trace: {}", detail.trim())));
    }
    Ok(())
}

/// Adds what `perf script` prints for `data`, parsing it as it arrives: the text of a minute of
/// a few busy threads is over a gigabyte.
fn read_perf_script(
    b: &mut TreeBuilder,
    perf: &str,
    data: &Path,
    cwd: &Path,
    env: &BTreeMap<String, String>,
) -> IdeResult<()> {
    let cannot_run = |e: std::io::Error| IdeError::unavailable(format!("cannot run {perf}: {e}"));
    let mut child = ide_core::process::prepare(&mut Command::new(perf))
        .args(["script", "-i"])
        .arg(data)
        .current_dir(cwd)
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(cannot_run)?;
    let stdout = child.stdout.take().expect("piped");
    let mut stderr = child.stderr.take().expect("piped");
    // Read on its own thread: perf would block on a full stderr pipe.
    let errors = std::thread::spawn(move || {
        let mut text = Vec::new();
        let _ = stderr.read_to_end(&mut text);
        text
    });
    // Takes `stdout`, so a perf still writing after a failed read ends instead of blocking `wait`.
    let parsed = formats::add_perf_script(b, BufReader::new(stdout));
    let status = child.wait().map_err(cannot_run)?;
    let errors = errors.join().unwrap_or_default();
    parsed.map_err(cannot_run)?;
    if !status.success() {
        return Err(IdeError::internal(format!("perf script failed: {}", String::from_utf8_lossy(&errors).trim())));
    }
    Ok(())
}

fn nothing_recorded(what: &str) -> IdeError {
    let mut msg = format!("The run produced no profile ({what}).");
    if cfg!(target_os = "macos") && what.contains("py-spy") {
        msg.push_str(" On macOS py-spy can only sample processes when it runs as root.");
    }
    IdeError::not_found(msg)
}

/// The JVM writes its recording when it exits. Stop on Windows ends it at once, after asking it
/// with `jcmd` to write the recording first, which needs `jcmd` from the program's JDK.
fn jfr_not_written() -> IdeError {
    let mut err = nothing_recorded("the JVM wrote no JFR recording");
    if cfg!(windows) {
        err.message.push_str(
            " On Windows Stop asks the JVM to write it with jcmd from the program's JDK first; a JRE has no jcmd. Run the program with a JDK, or let it exit by itself.",
        );
    }
    err
}

/// Adds every recording in `dir` to `b`; returns each method's first sampled line (1-based).
/// The JVM creates its file when the recording starts and fills it when it exits, so an empty
/// one is a JVM that was ended; a recording that cannot be read fails the whole profile.
fn add_jfr_recordings(b: &mut TreeBuilder, dir: &Path, mode: ProfileMode) -> IdeResult<HashMap<String, u32>> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .map_err(|e| IdeError::invalid(format!("Cannot read the JFR recordings: {e}")))?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e == "jfr"))
        .collect();
    files.sort();
    let mut lines: HashMap<String, u32> = HashMap::new();
    let mut written = false;
    for file in &files {
        let bytes =
            std::fs::read(file).map_err(|e| IdeError::invalid(format!("Cannot read the JFR recording: {e}")))?;
        if bytes.is_empty() {
            continue;
        }
        written = true;
        let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let found = jfr::add_recording(b, &bytes, mode).map_err(|e| {
            let which = if files.len() > 1 { format!(" {name}") } else { String::new() };
            IdeError::invalid(format!("Cannot read the JFR recording{which}: {e}"))
        })?;
        for (method, line) in found {
            lines.entry(method).and_modify(|l| *l = (*l).min(line)).or_insert(line);
        }
    }
    if files.is_empty() {
        return Err(nothing_recorded(
            "no JVM started a JFR recording (a Gradle build records the JavaExec tasks it runs)",
        ));
    }
    if !written {
        return Err(jfr_not_written());
    }
    Ok(lines)
}

/// The `mode` samples of the recording `bytes` as a profile, with class frames mapped to the
/// sources below `root`; `None` when the recording has none.
fn jfr_profile(bytes: &[u8], mode: ProfileMode, root: &Path) -> Result<Option<Profile>, String> {
    let mut b = TreeBuilder::new();
    let lines = jfr::add_recording(&mut b, bytes, mode)?;
    if b.is_empty() {
        return Ok(None);
    }
    let unit = if mode == ProfileMode::Allocations { "bytes" } else { "samples" };
    let mut profile = b.finish("JFR", unit, mode);
    jvm::resolve_sources(&mut profile, root);
    // The method's first sampled line: the closest to its declaration the recording knows.
    for f in profile.frames.iter_mut().filter(|f| f.file.is_some() && f.kind == ProfileFrameKind::Code) {
        f.line = lines.get(&f.name).map(|l| l - 1);
    }
    Ok(Some(profile))
}

/// The events a recording needs for CPU and allocation profiles.
const JFR_CPU_EVENTS: &str = "jdk.ExecutionSample";
const JFR_ALLOCATION_EVENTS: &str =
    "jdk.ObjectAllocationSample (JDK 16+), or jdk.ObjectAllocationInNewTLAB and jdk.ObjectAllocationOutsideTLAB";

/// A `.jfr` file the user opened (a server's, JDK Mission Control's, `-XX:StartFlightRecording`):
/// the samples of `mode`, or without one CPU samples, else allocation samples.
fn jfr_snapshot(bytes: &[u8], name: &str, root: &Path, mode: Option<ProfileMode>) -> IdeResult<Profile> {
    let read = |mode| {
        jfr_profile(bytes, mode, root).map_err(|e| {
            IdeError::invalid(format!("{name} is not a Java Flight Recorder recording that can be read ({e})."))
        })
    };
    let modes: &[ProfileMode] = match mode {
        Some(ProfileMode::Cpu) => &[ProfileMode::Cpu],
        Some(_) => &[ProfileMode::Allocations],
        None => &[ProfileMode::Cpu, ProfileMode::Allocations],
    };
    for &mode in modes {
        if let Some(profile) = read(mode)? {
            return Ok(profile);
        }
    }
    let missing = match mode {
        Some(ProfileMode::Cpu) => format!("CPU samples: it has no {JFR_CPU_EVENTS} events"),
        Some(_) => format!("allocation samples: it has no {JFR_ALLOCATION_EVENTS} events"),
        None => format!("CPU or allocation samples: it has no {JFR_CPU_EVENTS}, {JFR_ALLOCATION_EVENTS} events"),
    };
    Err(IdeError::not_found(format!("{name} has no {missing}. Record with settings=profile, or enable those events.")))
}

/// Reads the profile described by `spec`. Blocking: call from a blocking thread.
pub fn collect(spec: &ProfileSpec) -> IdeResult<Profile> {
    let mut b = TreeBuilder::new();
    match spec {
        ProfileSpec::CpuProfiles { dir, root } => {
            let mut texts = Vec::new();
            for f in files_with_ext(dir, "cpuprofile") {
                texts.push((std::fs::read_to_string(&f)?, f));
            }
            if texts.iter().any(|(t, _)| formats::cpuprofile_runs_code_of(t, root)) {
                texts.retain(|(t, _)| formats::cpuprofile_runs_code_of(t, root));
            }
            for (text, f) in texts {
                if let Err(e) = formats::add_cpuprofile(&mut b, &text) {
                    tracing::debug!("{}: {e}", f.display());
                }
            }
            if b.is_empty() {
                return Err(nothing_recorded("no .cpuprofile was written"));
            }
            Ok(b.finish("node --cpu-prof", "ms", ProfileMode::Cpu))
        }
        ProfileSpec::SnapshotFile { path, root, mode } => {
            let path: &Path = path.as_ref();
            let name =
                path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
            let bytes = std::fs::read(path).map_err(|e| IdeError::invalid(format!("Cannot read {name}: {e}")))?;
            let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
            if jfr::is_recording(&bytes) || ext == "jfr" {
                let root = root.as_ref().map(|r| r.as_ref()).or(path.parent()).unwrap_or(Path::new(""));
                return jfr_snapshot(&bytes, &name, root, *mode);
            }
            // The content decides (`node --cpu-prof-name=cpu.prof` writes JSON); the extension only
            // names what a file that is neither failed to be.
            let json = bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{');
            if pstats::looks_like_pstats(&bytes) || (!json && matches!(ext.as_str(), "pstats" | "pstat" | "prof")) {
                let bases: Vec<&Path> = root.iter().map(|r| r.as_ref()).chain(path.parent()).collect();
                let profile = pstats::read(&bytes, &bases, "cProfile")
                    .map_err(|e| IdeError::invalid(format!("{name} is not a cProfile snapshot ({e}).")))?;
                if profile.methods.is_empty() {
                    return Err(IdeError::invalid(format!("{name} has no calls.")));
                }
                return Ok(profile);
            }
            let text = String::from_utf8_lossy(&bytes);
            formats::add_cpuprofile(&mut b, &text)
                .map_err(|e| IdeError::invalid(format!("{name} is not a V8 CPU profile ({e}).")))?;
            if b.is_empty() {
                return Err(IdeError::invalid(format!("{name} has no samples.")));
            }
            let mut profile = b.finish("V8 CPU profile", "ms", ProfileMode::Cpu);
            // A profile recorded on another machine (CI) names files that aren't here.
            for f in &mut profile.frames {
                if f.file.as_ref().is_some_and(|p| !p.is_file()) {
                    (f.file, f.line) = (None, None);
                }
            }
            Ok(profile)
        }
        ProfileSpec::PythonRun { profiler, dir, root, thread } => {
            let file = thread.map_or_else(|| "profile.pstats".to_owned(), |t| format!("thread-{t}.pstats"));
            let bytes = std::fs::read(Path::new(dir.as_ref()).join(file)).map_err(|e| match e.kind() {
                // A run that was killed (a second Stop) or left through `os._exit`.
                std::io::ErrorKind::NotFound => nothing_recorded(&format!("{profiler} wrote no profile")),
                _ => IdeError::invalid(format!("Cannot read the {profiler} profile: {e}")),
            })?;
            let bases: [&Path; 2] = [root.as_ref(), dir.as_ref()];
            let mut profile = pstats::read(&bytes, &bases, profiler)
                .map_err(|e| IdeError::invalid(format!("Cannot read the {profiler} profile: {e}")))?;
            profile.threads = threads(dir.as_ref());
            if profile.methods.is_empty() {
                return Err(nothing_recorded(&format!("{profiler} recorded no calls")));
            }
            Ok(profile)
        }
        ProfileSpec::Memray { python, dir, root, env } => {
            let dir: &Path = dir.as_ref();
            let data = dir.join("memray.bin");
            if !data.is_file() {
                return Err(nothing_recorded("memray wrote no data"));
            }
            if std::fs::metadata(&data)?.len() == 0 {
                return Err(nothing_recorded(
                    "memray saves its data when the program ends, and this one was killed or exited abruptly",
                ));
            }
            let (program, interpreter_args) =
                python.split_first().ok_or_else(|| IdeError::invalid("No Python interpreter."))?;
            let csv = dir.join("memray.csv");
            let out = ide_core::process::prepare_tool(Command::new(program).current_dir(root).envs(env), None)
                .args(interpreter_args)
                // `-m memray` would put the project folder first on `sys.path`.
                .args(["-E", "-c"])
                .arg(format!(
                    "{}import runpy; runpy.run_module('memray', run_name='__main__', alter_sys=True)",
                    plan::WITHOUT_CWD
                ))
                .args(["transform", "csv", "-f", "-o"])
                .args([&csv, &data])
                .output()
                .map_err(|e| IdeError::unavailable(format!("cannot run {program}: {e}")))?;
            if !out.status.success() {
                return Err(IdeError::internal(format!(
                    "memray transform failed: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                )));
            }
            let text = String::from_utf8_lossy(&std::fs::read(&csv)?).into_owned();
            formats::add_memray_csv(&mut b, &text, root.as_ref(), &dir.join("python_profile.py"))
                .map_err(|e| IdeError::invalid(format!("Cannot read the memray report: {e}")))?;
            // Both can be large and are read once; a program that allocated nothing is an empty snapshot.
            for file in [&data, &csv] {
                if let Err(e) = std::fs::remove_file(file) {
                    tracing::debug!("{}: {e}", file.display());
                }
            }
            Ok(b.finish("memray", "bytes", ProfileMode::Allocations))
        }
        ProfileSpec::Folded { profiler, dir, ext, base, jvm_root, mode } => {
            for f in files_with_ext(dir, ext) {
                formats::add_folded(&mut b, &std::fs::read_to_string(&f)?, base, *mode != ProfileMode::Cpu);
            }
            if b.is_empty() {
                let mut err = nothing_recorded(&format!("{profiler} recorded no samples"));
                if *mode == ProfileMode::LiveObjects {
                    err.message.push_str(" Profiling live objects needs JDK 11 or newer.");
                }
                return Err(err);
            }
            let unit = if *mode == ProfileMode::Allocations { "bytes" } else { "samples" };
            let mut profile = b.finish(profiler, unit, *mode);
            if let Some(root) = jvm_root {
                jvm::resolve_sources(&mut profile, root);
            }
            Ok(profile)
        }
        ProfileSpec::Jfr { dir, root, mode } => {
            let lines = add_jfr_recordings(&mut b, dir, *mode)?;
            if b.is_empty() {
                let what = if *mode == ProfileMode::Cpu { "CPU" } else { "allocation" };
                return Err(nothing_recorded(&format!("JFR recorded no {what} samples")));
            }
            let unit = if *mode == ProfileMode::Allocations { "bytes" } else { "samples" };
            let mut profile = b.finish("JFR", unit, *mode);
            jvm::resolve_sources(&mut profile, root);
            // The method's first sampled line: the closest to its declaration the recording knows.
            for f in profile.frames.iter_mut().filter(|f| f.file.is_some() && f.kind == ProfileFrameKind::Code) {
                f.line = lines.get(&f.name).map(|l| l - 1);
            }
            Ok(profile)
        }
        ProfileSpec::Speedscope { file, tracer } => {
            if let Some(tracer) = tracer
                && !file.is_file()
            {
                convert_nettrace(tracer, file)?;
            }
            let text = std::fs::read_to_string(file).map_err(|e| match e.kind() {
                std::io::ErrorKind::NotFound => nothing_recorded("dotnet-trace wrote no trace"),
                _ => IdeError::invalid(format!("Cannot read the dotnet-trace profile: {e}")),
            })?;
            formats::add_speedscope(&mut b, &text)
                .map_err(|e| IdeError::invalid(format!("Cannot read the dotnet-trace profile: {e}")))?;
            if b.is_empty() {
                return Err(nothing_recorded("dotnet-trace recorded no CPU samples"));
            }
            Ok(b.finish("dotnet-trace", "ms", ProfileMode::Cpu))
        }
        ProfileSpec::Perf { perf, data, cwd, env } => {
            if !data.is_file() {
                return Err(nothing_recorded("perf wrote no data"));
            }
            read_perf_script(&mut b, perf, data.as_ref(), cwd.as_ref(), env)?;
            if b.is_empty() {
                return Err(nothing_recorded("perf recorded no samples"));
            }
            Ok(b.finish("perf", "samples", ProfileMode::Cpu))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folded(dir: &Path, mode: ProfileMode) -> ProfileSpec {
        ProfileSpec::Folded {
            profiler: "async-profiler".into(),
            dir: dir.to_path_buf().into(),
            ext: "collapsed".into(),
            base: dir.to_path_buf().into(),
            jvm_root: None,
            mode,
        }
    }

    #[test]
    fn live_without_samples_mentions_jdk11() {
        let dir = tempfile::tempdir().unwrap();
        let err = collect(&folded(dir.path(), ProfileMode::LiveObjects)).unwrap_err();
        assert!(err.message.contains("JDK 11"), "{}", err.message);
        let err = collect(&folded(dir.path(), ProfileMode::Allocations)).unwrap_err();
        assert!(!err.message.contains("JDK 11"), "{}", err.message);
    }

    #[test]
    fn allocation_profile_is_in_bytes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("profile-1.collapsed"), "A.main;byte[]_[i] 1024\n").unwrap();
        let p = collect(&folded(dir.path(), ProfileMode::Allocations)).unwrap();
        assert_eq!(p.unit, "bytes");
        assert_eq!(p.mode, ProfileMode::Allocations);
        assert_eq!(p.total, 1024.0);
        assert!(p.frames.iter().any(|f| f.name == "byte[]" && f.kind == ProfileFrameKind::AllocatedType));
    }

    #[test]
    fn an_opened_cpuprofile_keeps_only_local_sources() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("index.js");
        std::fs::write(&src, "").unwrap();
        let url = |p: &Path| format!("file://{}", p.display()).replace('\\', "/");
        let json = format!(
            r#"{{"nodes":[
            {{"id":1,"callFrame":{{"functionName":"(root)","url":"","lineNumber":-1}},"children":[2,3]}},
            {{"id":2,"callFrame":{{"functionName":"here","url":"{}","lineNumber":3}}}},
            {{"id":3,"callFrame":{{"functionName":"onCi","url":"file:///home/runner/work/app/x.js","lineNumber":1}}}}],
            "samples":[2,3,2],"timeDeltas":[0,1000,1000]}}"#,
            url(&src)
        );
        let path = dir.path().join("CPU.cpuprofile");
        std::fs::write(&path, json).unwrap();
        let p = collect(&ProfileSpec::SnapshotFile { path: path.into(), root: None, mode: None }).unwrap();
        assert_eq!((p.unit.as_str(), p.mode), ("ms", ProfileMode::Cpu));
        let frame = |name: &str| p.frames.iter().find(|f| f.name == name).unwrap();
        assert_eq!(frame("here").file.as_deref(), Some(src.as_path()));
        assert_eq!(frame("here").line, Some(3));
        assert_eq!((frame("onCi").file.as_ref(), frame("onCi").line), (None, None));
    }

    #[test]
    fn an_opened_file_that_is_no_cpuprofile_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        for (file, text, says) in [
            ("notes.cpuprofile", "hello", "is not a V8 CPU profile"),
            ("other.cpuprofile", r#"{"a":1}"#, "is not a V8 CPU profile (no nodes)"),
            ("empty.cpuprofile", r#"{"nodes":[],"samples":[],"timeDeltas":[]}"#, "has no samples"),
        ] {
            let path = dir.path().join(file);
            std::fs::write(&path, text).unwrap();
            let err = collect(&ProfileSpec::SnapshotFile { path: path.into(), root: None, mode: None }).unwrap_err();
            assert_eq!(err.message.split_once(' ').unwrap().0, file);
            assert!(err.message.contains(says), "{}", err.message);
        }
        let missing = collect(&ProfileSpec::SnapshotFile {
            path: dir.path().join("gone.cpuprofile").into(),
            root: None,
            mode: None,
        });
        assert!(missing.unwrap_err().message.starts_with("Cannot read gone.cpuprofile"));
    }

    #[test]
    fn an_opened_pstats_file_is_told_apart_by_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("run.out");
        std::fs::write(&path, include_bytes!("../testdata/fib.prof")).unwrap();
        std::fs::write(dir.path().join("work.py"), "").unwrap();
        let p = collect(&ProfileSpec::SnapshotFile { path: path.into(), root: None, mode: None }).unwrap();
        assert_eq!((p.profiler.as_str(), p.unit.as_str()), ("cProfile", "ms"));
        assert!(!p.calls.is_empty());
        let fib = p.frames.iter().find(|f| f.name == "fib").unwrap();
        assert_eq!(fib.file.as_deref(), Some(dir.path().join("work.py").as_path()), "relative to the snapshot");

        // A Go pprof profile (gzip) named `.prof`.
        let bad = dir.path().join("bad.prof");
        std::fs::write(&bad, b"\x1f\x8b\x08\x00").unwrap();
        let err = collect(&ProfileSpec::SnapshotFile { path: bad.into(), root: None, mode: None }).unwrap_err();
        assert!(err.message.starts_with("bad.prof is not a cProfile snapshot"), "{}", err.message);

        // `node --cpu-prof --cpu-prof-name=cpu.prof`.
        let v8 = dir.path().join("cpu.prof");
        let json = r#"{"nodes":[{"id":1,"callFrame":{"functionName":"(root)","url":"","lineNumber":-1},"children":[2]},
            {"id":2,"callFrame":{"functionName":"work","url":"","lineNumber":0}}],"samples":[2,2],"timeDeltas":[0,1000]}"#;
        std::fs::write(&v8, json).unwrap();
        let p = collect(&ProfileSpec::SnapshotFile { path: v8.into(), root: None, mode: None }).unwrap();
        assert_eq!(p.profiler, "V8 CPU profile");
    }

    #[test]
    fn a_jfr_recording_never_written_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("recording.jfr");
        let spec = || ProfileSpec::Jfr {
            dir: dir.path().to_path_buf().into(),
            root: dir.path().to_path_buf().into(),
            mode: ProfileMode::Cpu,
        };
        let err = collect(&spec()).unwrap_err();
        assert!(err.message.contains("no JVM started a JFR recording"), "{}", err.message);
        // Created when the recording started, left empty by a JVM that was ended.
        std::fs::write(&file, "").unwrap();
        let err = collect(&spec()).unwrap_err();
        assert!(err.message.contains("wrote no JFR recording"), "{}", err.message);
        std::fs::write(&file, "not a recording").unwrap();
        assert!(collect(&spec()).unwrap_err().message.contains("no JFR header"));
        std::fs::write(&file, include_bytes!("../testdata/busy.jfr")).unwrap();
        let p = collect(&spec()).unwrap();
        assert_eq!((p.profiler.as_str(), p.unit.as_str(), p.total), ("JFR", "samples", 56.0));
    }

    #[test]
    fn the_recordings_of_several_jvms_make_one_profile() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("app_run.jfr"), include_bytes!("../testdata/busy.jfr")).unwrap();
        std::fs::write(dir.path().join("lib_run.jfr"), include_bytes!("../testdata/busy.jfr")).unwrap();
        // A JVM ended before it wrote anything, and the init script beside the recordings.
        std::fs::write(dir.path().join("tool_run.jfr"), "").unwrap();
        std::fs::write(dir.path().join("jfr.init.gradle"), "// not a recording").unwrap();
        let spec = ProfileSpec::Jfr {
            dir: dir.path().to_path_buf().into(),
            root: dir.path().to_path_buf().into(),
            mode: ProfileMode::Cpu,
        };
        assert_eq!(collect(&spec).unwrap().total, 112.0);
    }

    #[test]
    fn a_jfr_file_opens_as_a_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let open = |name: &str, bytes: &[u8], mode| {
            let path = dir.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            collect(&ProfileSpec::SnapshotFile { path: path.into(), root: None, mode })
        };
        let busy = include_bytes!("../testdata/busy.jfr");
        // CPU samples first; the allocations when asked for. The content decides, not the name.
        let p = open("server.recording", busy, None).unwrap();
        assert_eq!((p.profiler.as_str(), p.unit.as_str(), p.total), ("JFR", "samples", 56.0));
        let p = open("busy.jfr", busy, Some(ProfileMode::Allocations)).unwrap();
        assert_eq!((p.unit.as_str(), p.mode), ("bytes", ProfileMode::Allocations));
        // Two chunks (a recording that rotated, or `jfr assemble`): both count.
        assert_eq!(open("two.jfr", &[&busy[..], &busy[..]].concat(), None).unwrap().total, 112.0);

        // `-XX:StartFlightRecording=settings=allocations.jfc` (testdata): no execution samples.
        let alloc = include_bytes!("../testdata/allocations.jfr");
        let p = open("alloc.jfr", alloc, None).unwrap();
        assert_eq!(p.mode, ProfileMode::Allocations, "without CPU samples it shows the allocations");
        let err = open("alloc.jfr", alloc, Some(ProfileMode::Cpu)).unwrap_err();
        assert!(
            err.message.contains("alloc.jfr has no CPU samples: it has no jdk.ExecutionSample events"),
            "{}",
            err.message
        );

        // Cut short in its only chunk, and not a recording at all.
        let err = open("cut.jfr", &busy[..busy.len() / 2], None).unwrap_err();
        assert!(
            err.message.starts_with("cut.jfr is not a Java Flight Recorder recording that can be read ("),
            "{}",
            err.message
        );
        let err = open("text.jfr", b"hello", None).unwrap_err();
        assert!(err.message.contains("no JFR header"), "{}", err.message);
    }

    #[test]
    fn a_jfr_file_maps_frames_to_the_project_sources() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src/main/java/com/example");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("Busy.java"), include_str!("../testdata/Busy.java")).unwrap();
        let path = dir.path().join("recordings").join("busy.jfr");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, include_bytes!("../testdata/busy.jfr")).unwrap();
        let spec =
            ProfileSpec::SnapshotFile { path: path.into(), root: Some(dir.path().to_path_buf().into()), mode: None };
        let p = collect(&spec).unwrap();
        let spin = p.frames.iter().find(|f| f.name == "com.example.Busy.spin").unwrap();
        assert_eq!(spin.file.as_deref(), Some(src.join("Busy.java").as_path()));
        assert_eq!(spin.line, Some(16), "the first sampled line of `spin`, 0-based");
    }

    /// Collects with `sh` standing in for perf: `sh script -i perf.data` runs `script` from `cwd`.
    #[cfg(unix)]
    fn collect_from_perf(script: &str) -> IdeResult<Profile> {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("perf.data");
        std::fs::write(dir.path().join("script"), script).unwrap();
        std::fs::write(&data, "").unwrap();
        collect(&ProfileSpec::Perf {
            perf: "sh".into(),
            data: data.into(),
            cwd: dir.path().to_path_buf().into(),
            env: BTreeMap::from([("SYMBOL".to_owned(), "work".to_owned())]),
        })
    }

    #[cfg(unix)]
    #[test]
    fn perf_warnings_do_not_block_its_output() {
        // More than a pipe holds, on both streams and in turn.
        let p = collect_from_perf(
            r#"
            i=0
            while [ $i -lt 3000 ]; do
                printf 'warning %0100d\n' $i >&2
                printf 'app 1 1.0: cpu-clock:\n\t  1 %s+0x1 (/bin/app)\n\t  2 main+0x2 (/bin/app)\n\n' $SYMBOL
                i=$((i + 1))
            done"#,
        )
        .unwrap();
        assert_eq!((p.profiler.as_str(), p.unit.as_str(), p.total), ("perf", "samples", 3000.0));
        let names: Vec<&str> = p.frames.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["all", "main", "work"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_perf_script_reports_its_error() {
        // What it printed before it failed is no profile.
        let err = collect_from_perf(
            "printf 'app 1 1.0: cpu-clock:\n\t  1 main+0x1 (/bin/app)\n\n'; echo 'incompatible file format' >&2; exit 1",
        )
        .unwrap_err();
        assert_eq!(err.message, "perf script failed: incompatible file format");
        let err = collect_from_perf("exit 0").unwrap_err();
        assert!(err.message.contains("perf recorded no samples"), "{}", err.message);
    }

    #[test]
    fn cpu_profile_stays_in_samples() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("profile-1.collapsed"), "A.main;work_[j] 3\n").unwrap();
        let p = collect(&folded(dir.path(), ProfileMode::Cpu)).unwrap();
        assert_eq!((p.unit.as_str(), p.mode), ("samples", ProfileMode::Cpu));
    }

    #[test]
    fn speedscope_keeps_cpu_time_below_the_thread() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("trace.speedscope.json");
        let frames = [
            "Process64 dotnet (1)",
            "Threads",
            "Thread (7)",
            "App!Main()",
            "App!Work()",
            "CPU_TIME",
            "UNMANAGED_CODE_TIME",
        ];
        let ev = |kind: &str, frame: usize, at: f64| serde_json::json!({"type": kind, "frame": frame, "at": at});
        let json = serde_json::json!({
            "shared": {"frames": frames.iter().map(|n| serde_json::json!({"name": n})).collect::<Vec<_>>()},
            "profiles": [
                {"type": "evented", "events": [
                    ev("O", 0, 0.0), ev("O", 1, 0.0), ev("O", 2, 0.0), ev("O", 3, 0.0),
                    ev("O", 5, 0.0), ev("C", 5, 2.0),
                    ev("O", 4, 2.0), ev("O", 5, 2.0), ev("C", 5, 8.0), ev("C", 4, 8.0),
                    // Blocked: not CPU time.
                    ev("O", 6, 8.0), ev("C", 6, 100.0),
                    ev("C", 3, 100.0),
                ]},
                // A stopped trace can close what it never opened.
                {"type": "evented", "events": [ev("C", 3, 0.0), ev("C", 2, 1.0)]},
                // No `Thread (…)` frame: not a thread's stack, so nothing to attribute.
                {"type": "evented", "events": [
                    ev("O", 0, 0.0), ev("O", 3, 0.0), ev("O", 5, 0.0), ev("C", 5, 3.0), ev("C", 3, 3.0), ev("C", 0, 3.0),
                ]},
                // The thread frame is the top of the stack, or directly under CPU_TIME: no method to attribute.
                {"type": "evented", "events": [
                    ev("O", 2, 0.0), ev("C", 2, 1.0), ev("O", 2, 1.0), ev("O", 5, 1.0), ev("C", 5, 4.0), ev("C", 2, 4.0),
                ]},
                // A frame index past `shared.frames`: the interval is skipped, not shown as an empty name.
                {"type": "evented", "events": [
                    ev("O", 2, 0.0), ev("O", 99, 0.0), ev("O", 5, 0.0), ev("C", 5, 5.0), ev("C", 99, 5.0), ev("C", 2, 5.0),
                ]},
            ],
        });
        std::fs::write(&file, json.to_string()).unwrap();
        let p = collect(&ProfileSpec::Speedscope { file: file.clone().into(), tracer: None }).unwrap();
        assert_eq!((p.profiler.as_str(), p.unit.as_str(), p.total), ("dotnet-trace", "ms", 8.0));
        let names: Vec<&str> = p.frames.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["all", "App!Main()", "App!Work()"]);
        let main = &p.nodes[p.nodes[0].children[0] as usize];
        assert_eq!((main.total, main.self_weight), (8.0, 2.0));

        std::fs::write(&file, r#"{"shared":{"frames":[]},"profiles":[]}"#).unwrap();
        let err = collect(&ProfileSpec::Speedscope { file: file.clone().into(), tracer: None }).unwrap_err();
        assert!(err.message.contains("no CPU samples"), "{}", err.message);
        let err =
            collect(&ProfileSpec::Speedscope { file: dir.path().join("gone.json").into(), tracer: None }).unwrap_err();
        assert!(err.message.contains("wrote no trace"), "{}", err.message);

        // A trace left behind that the converter can't turn into speedscope: its error is kept.
        let speedscope = dir.path().join("cut.speedscope.json");
        std::fs::write(dir.path().join("cut.nettrace"), "x").unwrap();
        let spec =
            |tracer: &str| ProfileSpec::Speedscope { file: speedscope.clone().into(), tracer: Some(tracer.into()) };
        let err = collect(&spec("no-such-dotnet-trace")).unwrap_err();
        assert!(err.message.contains("Cannot run no-such-dotnet-trace"), "{}", err.message);
        #[cfg(unix)]
        {
            let err = collect(&spec("false")).unwrap_err();
            assert!(err.message.contains("could not convert"), "{}", err.message);
        }
        // No trace to convert: still the missing-trace error.
        let none = dir.path().join("none.speedscope.json");
        let err = collect(&ProfileSpec::Speedscope { file: none.into(), tracer: Some("no-such-dotnet-trace".into()) })
            .unwrap_err();
        assert!(err.message.contains("wrote no trace"), "{}", err.message);
    }
}
