// Ported from JetBrains intellij-community plugins/mcp-server (mcpserver.toolsets/src/general/ExecutionToolset.kt,
// mcpserver.toolsets/src/util/execution.util.kt, mcpserver.toolsets/src/util/RunConfigurationBuildErrors.kt), Apache-2.0.
//! `get_run_configurations` and `execute_run_configuration`.

use super::build::build_once;
use super::output::OutputCollector;
use super::process::{quote, split_words};
use super::targets;
use crate::Project;
use crate::mcp::page::{OFFSET, Page};
use crate::mcp::run::timeout;
use crate::mcp::tool::{Call, Output, Param, ParamType, Tool};
use ide_build::compile::BuildKind;
use ide_core::{IdeError, IdeResult, RunId, Severity};
use ide_run::{OutputChunk, RunConfig};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

const DEFAULT_TIMEOUT_MS: usize = 10_000;
/// Configurations `get_run_configurations` lists by default.
const CONFIGURATIONS_LIMIT: usize = 100;
/// Output of a failed before-launch process kept for the error message.
const MAX_PROCESS_OUTPUT_LENGTH: usize = 20_000;
/// A before-launch build gets this long.
const BEFORE_LAUNCH_BUILD_TIMEOUT: Duration = Duration::from_secs(3600);

pub(crate) async fn load_configs(call: &Call) -> IdeResult<Vec<RunConfig>> {
    let host = call.host();
    let window = call.window().to_owned();
    let h = host.clone();
    host.blocking(move || crate::ops::run::configs(&h, &window)).await
}

/// The configurations of the window that belong to the project the call names: all of them for
/// the window's own project, those that run in it (or come from it) for an attached one.
pub(crate) fn own_configs(call: &Call, configs: &[RunConfig]) -> Vec<RunConfig> {
    let from = format!("workspace:{}:", crate::project::project_key(call.root()));
    let own =
        |c: &&RunConfig| !call.is_attached() || c.id.starts_with(&from) || config_dir(call, c).starts_with(call.root());
    configs.iter().filter(own).cloned().collect()
}

/// Where `config` runs: its directory goes by the window's project.
fn config_dir(call: &Call, config: &RunConfig) -> std::path::PathBuf {
    config.cwd.as_deref().map_or_else(|| call.window_root().to_path_buf(), |d| call.window_root().join(d))
}

/// Where `config` is about to run; without a directory of its own, the project the call names.
pub(crate) fn launch_dir(call: &Call, config: &mut RunConfig) -> std::path::PathBuf {
    if call.is_attached() && config.cwd.is_none() {
        config.cwd = Some(call.root().to_path_buf().into());
    }
    config_dir(call, config)
}

pub(crate) fn supports_overrides(config: &RunConfig) -> bool {
    config.extras.compound.is_empty() && !config.command.trim().is_empty()
}

fn command_line(config: &RunConfig) -> String {
    std::iter::once(config.command.clone()).chain(config.args.iter().map(|a| quote(a))).collect::<Vec<_>>().join(" ")
}

fn describe_config(call: &Call, c: &RunConfig) -> Value {
    let mut v = json!({
        "name": c.name,
        "description": c.kind,
        "supportsDynamicLaunchOverrides": supports_overrides(c),
    });
    if supports_overrides(c) {
        v["commandLine"] = command_line(c).into();
        if c.cwd.is_some() {
            v["workingDirectory"] = call.display(&config_dir(call, c)).into();
        }
        // A detected configuration's environment is the IDE's own (its tools on `PATH`).
        if !c.env.is_empty() && !c.detected {
            v["environment"] = json!(c.env);
        }
    }
    v
}

/// A file of the project at `root` to look for run points in: its `/`-separated
/// project-relative path and current text (unsaved edits included).
fn read_file(project: &Project, root: &Path, path: &Path, file: &str) -> IdeResult<(String, String)> {
    let meta = std::fs::metadata(path).map_err(|_| IdeError::not_found(format!("File not found: {file}")))?;
    if !meta.is_file() {
        return Err(IdeError::invalid(format!("Not a file: {file}")));
    }
    let rel = crate::mcp::tool::shown(root, path);
    let text = match project.documents.text_of(path) {
        Some(text) => text,
        None => std::fs::read_to_string(path).map_err(|e| IdeError::invalid(format!("Cannot read {file}: {e}")))?,
    };
    Ok((rel, text))
}

/// Reads `file` and runs `scan` (root, relative path, text) over it off the async threads:
/// the run point patterns go over up to 400 KB of text.
async fn scan_file<T: Send + 'static>(
    call: &Call,
    file: &str,
    scan: impl FnOnce(&Path, &str, &str) -> IdeResult<T> + Send + 'static,
) -> IdeResult<T> {
    let path = call.resolve_inside(file)?;
    let project = call.project().clone();
    let root = call.root().to_path_buf();
    let file = file.to_owned();
    call.host()
        .blocking(move || {
            let (rel, text) = read_file(&project, &root, &path, &file)?;
            scan(&root, &rel, &text)
        })
        .await
}

pub fn get_run_configurations() -> Tool {
    Tool::new(
        "get_run_configurations",
        "Returns either project run configurations or executable code locations, depending on the input.

Without `filePath`, this tool lists the project's existing run configurations. The result includes configuration
names and, when available, launch details such as program arguments, working directory, environment variables,
and `supportsDynamicLaunchOverrides`.

`supportsDynamicLaunchOverrides` is the source-of-truth capability flag for one-time launch overrides
(`programArguments`, `workingDirectory`, `envs`) in `execute_run_configuration` and `xdebug_start_debugger_session`.
Only pass those override parameters when this flag is `true` for the selected configuration.

With `filePath`, this tool discovers executable entry points (run points) in that file, such as test methods,
main methods, or other executable entry points where the IDE shows a Run gutter icon. The result contains `filePath` and
`runPoints`; use the returned line numbers with `execute_run_configuration` to run from code.
In OpenIDEA the configurations are the saved ones and those detected from the build files (package.json scripts, \
Cargo targets, Gradle/Maven tasks, Go, Python, Makefile…); `description` is the configuration type and `commandLine` \
the whole command. Run points are found in Rust, JavaScript/TypeScript, Python, Go and PHP (PHPUnit and Pest) files, \
and, with the project open in a window, in Java, Kotlin, Scala and Groovy files.",
        |call| async move {
            let configs = own_configs(&call, &load_configs(&call).await?);
            if let Some(file) = call.opt_str("filePath")? {
                if let Some(found) = window_run_points(&call, &file, None).await? {
                    let points: Vec<Value> = found
                        .iter()
                        .map(|p| {
                            json!({
                                "line": p.line,
                                "description": format!("Run '{}'", p.config.name),
                                "elementText": p.element_text,
                            })
                        })
                        .collect();
                    return Output::json(json!({ "filePath": file, "runPoints": points }));
                }
                let points = scan_file(&call, &file, move |root, rel, text| {
                    let mut points: Vec<Value> = Vec::new();
                    let mut lines = std::collections::HashSet::new();
                    for t in targets::detect(text, rel) {
                        if lines.contains(&t.line) {
                            continue;
                        }
                        if let Some(config) = targets::target_config(root, &t, rel, &configs, text) {
                            lines.insert(t.line);
                            points.push(json!({
                                "line": t.line + 1,
                                "description": format!("Run '{}'", config.name),
                                "elementText": t.name,
                            }));
                        }
                    }
                    Ok(points)
                })
                .await?;
                return Output::json(json!({ "filePath": file, "runPoints": points }));
            }
            let page = Page::of(&call, CONFIGURATIONS_LIMIT)?;
            let query = call.opt_str("query")?.map(|q| q.to_lowercase());
            let paths = crate::mcp::search::PathScope::of(&call)?;
            let list: Vec<Value> = configs
                .iter()
                // A configuration belongs where it runs.
                .filter(|c| paths.is_unset() || paths.matches_dir(&config_dir(&call, c)))
                .filter(|c| {
                    query.as_ref().is_none_or(|q| {
                        [c.name.as_str(), c.kind.as_str(), command_line(c).as_str()]
                            .iter()
                            .any(|s| s.to_lowercase().contains(q.as_str()))
                    })
                })
                .map(|c| describe_config(&call, c))
                .collect();
            let mut out = Map::new();
            let list = page.take(list, &mut out);
            out.insert("configurations".into(), list.into());
            Output::json(Value::Object(out))
        },
    )
    .write()
    .param(Param::optional(
        "filePath",
        ParamType::String,
        "Optional file path relative to the project root. When provided, returns run points (executable entry points) \
in the file instead of project-wide run configurations.",
    ))
    .param(Param::optional("query", ParamType::String, "Only configurations whose name, type or command contains it"))
    .param(crate::mcp::search::paths_param())
    .param(Param::optional("limit", ParamType::Integer, "Configurations to return at most (default 100)"))
    .param(Param::optional("offset", ParamType::Integer, OFFSET))
}

/// What `execute_run_configuration` and `xdebug_start_debugger_session` run.
pub(crate) enum ExecutionTarget {
    ByName(String),
    ByContext(String, i64),
}

pub(crate) fn execution_target(
    name: Option<String>,
    file: Option<String>,
    line: Option<i64>,
) -> IdeResult<ExecutionTarget> {
    let name = name.filter(|n| !n.trim().is_empty());
    let file = file.filter(|f| !f.trim().is_empty());
    match (name, file, line) {
        (Some(_), f, l) if f.is_some() || l.is_some() => {
            Err(IdeError::invalid("Pass either configurationName or filePath + line, but not both."))
        }
        (Some(name), _, _) => Ok(ExecutionTarget::ByName(name)),
        (None, Some(file), Some(line)) => Ok(ExecutionTarget::ByContext(file, line)),
        (None, Some(_), None) | (None, None, Some(_)) => {
            Err(IdeError::invalid("Pass both filePath and line together, or use configurationName."))
        }
        (None, None, None) => Err(IdeError::invalid("Pass either configurationName or filePath + line.")),
    }
}

/// A run point the project window found.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct WindowRunPoint {
    /// 1-based.
    line: u32,
    element_text: String,
    config: RunConfig,
}

/// The run points of a JVM file, which only the editor's parser finds: all of them, or the one
/// at `line` (1-based). `None` for another language or without a window.
async fn window_run_points(call: &Call, file: &str, line: Option<u32>) -> IdeResult<Option<Vec<WindowRunPoint>>> {
    let path = call.resolve_inside(file)?;
    let jvm = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| matches!(e, "java" | "kt" | "kts" | "scala" | "groovy"));
    if !jvm || !call.has_window() {
        return Ok(None);
    }
    let text = scan_file(call, file, |_, _, text| Ok(text.to_owned())).await?;
    if text.len() > targets::MAX_SCAN {
        return Ok(Some(Vec::new()));
    }
    let request = ide_core::event::McpUiRequest::RunPoints { path: path.into(), text, line };
    let answer = tokio::time::timeout(Duration::from_secs(15), call.ask_value(request))
        .await
        .map_err(|_| IdeError::invalid("timed out finding the run points"))??
        .unwrap_or_default();
    let points = serde_json::from_str(&answer).map_err(|e| IdeError::internal(format!("run points: {e}")))?;
    Ok(Some(points))
}

/// The temporary configuration of the run point at `file:line` (1-based): the innermost target
/// enclosing that line (as JetBrains walks up to the enclosing test), else the whole file's
/// (its tests, its main function).
pub(crate) async fn config_from_code_location(
    call: &Call,
    configs: Vec<RunConfig>,
    file: &str,
    line: i64,
) -> IdeResult<RunConfig> {
    let file_name = file.to_owned();
    if let Ok(at) = u32::try_from(line)
        && at > 0
        && let Some(points) = window_run_points(call, file, Some(at)).await?
    {
        return points.into_iter().next().map(|p| p.config).ok_or_else(|| no_run_point(file, line));
    }
    scan_file(call, file, move |root, rel, text| {
        if line < 1 {
            return Err(IdeError::invalid(format!("Line number must be >= 1, got: {line}")));
        }
        let count = text.split('\n').count();
        if line as usize > count {
            return Err(IdeError::invalid(format!("Line {line} is out of range (file has {count} lines)")));
        }
        targets::enclosing(text, rel, line as usize - 1)
            .iter()
            .find_map(|t| targets::target_config(root, t, rel, &configs, text))
            .or_else(|| targets::context_config(root, rel, &configs, text))
            .ok_or_else(|| no_run_point(&file_name, line))
    })
    .await
}

fn no_run_point(file: &str, line: i64) -> IdeError {
    IdeError::not_found(format!(
        "No run configuration could be created from {file}:{line}. Use get_run_configurations with filePath to find \
valid run locations."
    ))
}

/// Applies the one-off overrides (JetBrains' `prepareRunConfigurationForExecution`): a missing or
/// empty string keeps the value, a whitespace-only one clears it; `envs` merge over the configuration's.
pub(crate) fn apply_overrides(
    config: &mut RunConfig,
    root: &Path,
    args: Option<String>,
    cwd: Option<String>,
    envs: Option<Vec<(String, String)>>,
) -> IdeResult<()> {
    let args = args.filter(|a| !a.is_empty());
    let cwd = cwd.filter(|d| !d.is_empty());
    if args.is_none() && cwd.is_none() && envs.is_none() {
        return Ok(());
    }
    if !supports_overrides(config) {
        return Err(IdeError::invalid(format!(
            "Run configuration '{}' of type '{}' doesn't support dynamic launch overrides (programArguments, \
workingDirectory, envs).",
            config.name,
            if config.extras.compound.is_empty() { config.kind.as_str() } else { "Compound" }
        )));
    }
    if let Some(args) = args {
        let words = split_words(&args)?;
        // A configuration that is one shell line (`npm run dev`, no separate arguments)
        // keeps its command and gets the new line's arguments appended.
        let shell_line = config.args.is_empty() && config.command.trim().contains(char::is_whitespace);
        if shell_line {
            if !words.is_empty() {
                config.command = format!("{} {}", config.command.trim(), args.trim());
            }
        } else {
            config.args = super::program_args::with_program_args(&config.command, &config.args, words);
        }
    }
    if let Some(dir) = cwd {
        if dir.trim().is_empty() {
            config.cwd = None;
        } else {
            let path = crate::mcp::tool::resolve_inside(root, &dir)?;
            if !path.is_dir() {
                return Err(IdeError::not_found(format!("workingDirectory {} is not a directory", path.display())));
            }
            config.cwd = Some(path.into());
        }
    }
    config.env.extend(envs.into_iter().flatten());
    Ok(())
}

/// Polls how run `id` ended: `None` while running, else its exit code (if known).
/// The runs `execute_run_configuration` started: `stop_run` takes their `runId`, and only theirs,
/// not the user's own runs.
static STARTED: LazyLock<Mutex<HashSet<RunId>>> = LazyLock::new(Default::default);

/// Run configuration parameter naming the `execute_run_configuration` call a start belongs to.
pub const CONFIG_RUN_PARAM: &str = "mcp.configRun";

/// The `execute_run_configuration` calls waiting for the Run tool window to start their run.
struct ConfigLaunch {
    output: Arc<Mutex<OutputCollector>>,
    started: Option<Result<ide_run::RunInfo, String>>,
}
static LAUNCHES: LazyLock<Mutex<HashMap<u64, ConfigLaunch>>> = LazyLock::new(Default::default);
static NEXT_LAUNCH: AtomicU64 = AtomicU64::new(1);

/// The Run tool window's start of an `execute_run_configuration` run: its output also goes to
/// the call's output file, and the call learns the run it started.
pub(crate) struct ConfigRunLaunch {
    token: u64,
    output: Arc<Mutex<OutputCollector>>,
}

/// The call `config` was started for (its first start only; a rerun from the tab is the user's).
pub(crate) fn config_run_launch(config: &RunConfig) -> Option<ConfigRunLaunch> {
    let token = config.extras.params.get(CONFIG_RUN_PARAM)?.parse().ok()?;
    let launches = LAUNCHES.lock();
    let launch = launches.get(&token).filter(|l| l.started.is_none())?;
    Some(ConfigRunLaunch { token, output: launch.output.clone() })
}

impl ConfigRunLaunch {
    pub(crate) fn wrap_output(&self, on_output: crate::ops::Emit<OutputChunk>) -> crate::ops::Emit<OutputChunk> {
        let output = self.output.clone();
        Arc::new(move |chunk: OutputChunk| {
            // As JetBrains skips `ProcessOutputType.SYSTEM` (`Process finished…`).
            if let OutputChunk::Stdout { text } | OutputChunk::Stderr { text } = &chunk {
                output.lock().append(text);
            }
            on_output(chunk);
        })
    }

    pub(crate) fn started(&self, result: &IdeResult<ide_run::RunInfo>) {
        if let Some(launch) = LAUNCHES.lock().get_mut(&self.token) {
            launch.started = Some(result.clone().map_err(|e| e.message));
        }
    }
}

/// Run configuration parameter naming an MCP capture that must outlive the start-time client.
pub const PROCESS_CAPTURE_PARAM: &str = "mcp.processCapture";

type CaptureFn = Box<dyn FnMut(&str) + Send>;

struct ProcessCaptureState {
    append: Mutex<CaptureFn>,
}
static CAPTURES: LazyLock<Mutex<HashMap<u64, Arc<ProcessCaptureState>>>> = LazyLock::new(Default::default);
static NEXT_CAPTURE: AtomicU64 = AtomicU64::new(1);

/// Capture for an MCP-started run whose console client may later be replaced.
pub(crate) struct ProcessCaptureLaunch {
    output: Arc<ProcessCaptureState>,
}

pub(crate) struct ForgetCapture(u64);
impl Drop for ForgetCapture {
    fn drop(&mut self) {
        CAPTURES.lock().remove(&self.0);
    }
}

/// Registers `append` as a start-time output tap and names it on `config`.
pub(crate) fn attach_process_capture(
    config: &mut RunConfig,
    append: impl FnMut(&str) + Send + 'static,
) -> ForgetCapture {
    let token = NEXT_CAPTURE.fetch_add(1, Ordering::Relaxed);
    CAPTURES.lock().insert(token, Arc::new(ProcessCaptureState { append: Mutex::new(Box::new(append)) }));
    config.extras.params.insert(PROCESS_CAPTURE_PARAM.into(), token.to_string());
    ForgetCapture(token)
}

pub(crate) fn process_capture_launch(config: &RunConfig) -> Option<ProcessCaptureLaunch> {
    let token = config.extras.params.get(PROCESS_CAPTURE_PARAM)?.parse().ok()?;
    let output = CAPTURES.lock().get(&token)?.clone();
    Some(ProcessCaptureLaunch { output })
}

impl ProcessCaptureLaunch {
    pub(crate) fn wrap_output(&self, on_output: crate::ops::Emit<OutputChunk>) -> crate::ops::Emit<OutputChunk> {
        let output = self.output.clone();
        Arc::new(move |chunk: OutputChunk| {
            if let OutputChunk::Stdout { text } | OutputChunk::Stderr { text } = &chunk {
                (output.append.lock())(text);
            }
            on_output(chunk);
        })
    }
}

/// Starts `config` in the Run tool window, as the user's Run would: a tab with its console and
/// Stop. Its before launch tasks already ran.
async fn start_in_run_window(
    call: &Call,
    mut config: RunConfig,
    output: Arc<Mutex<OutputCollector>>,
) -> IdeResult<ide_run::RunInfo> {
    struct Forget(u64);
    impl Drop for Forget {
        fn drop(&mut self) {
            LAUNCHES.lock().remove(&self.0);
        }
    }
    let token = NEXT_LAUNCH.fetch_add(1, Ordering::Relaxed);
    LAUNCHES.lock().insert(token, ConfigLaunch { output, started: None });
    let _forget = Forget(token);
    config.extras.params.insert(CONFIG_RUN_PARAM.into(), token.to_string());
    let config = serde_json::to_value(&config).map_err(|e| IdeError::invalid(e.to_string()))?;
    let asked = call.ask(ide_core::event::McpUiRequest::RunConfiguration { config }).await;
    let started = LAUNCHES.lock().get_mut(&token).and_then(|l| l.started.take());
    match (asked, started) {
        (_, Some(Ok(info))) => Ok(info),
        (_, Some(Err(message))) => Err(IdeError::invalid(message)),
        (Err(e), None) => Err(e),
        (Ok(()), None) => Err(IdeError::invalid("the run did not start")),
    }
}

pub(super) fn started_by_mcp(id: RunId) -> bool {
    STARTED.lock().contains(&id)
}

pub(super) fn forget_started(id: RunId) {
    STARTED.lock().remove(&id);
}

pub(super) fn run_exit(host: &crate::Host, id: RunId) -> Option<Option<i32>> {
    match host.processes.exit_code(id) {
        Ok(exit) => exit,
        // Remote (SSH) runs, or a finished run already forgotten: the run list knows whether it runs.
        Err(_) => match crate::ops::run::run_list(host).into_iter().find(|r| r.id == id) {
            Some(r) if r.running => None,
            _ => Some(None),
        },
    }
}

/// Waits for run `id` to exit, until `deadline`: `None` when it is still running. Cancelling
/// the call stops the run.
pub(super) async fn wait_exit(call: &Call, id: RunId, deadline: Option<Instant>) -> IdeResult<Option<Option<i32>>> {
    let host = call.host();
    loop {
        if let Some(exit) = run_exit(&host, id) {
            return Ok(Some(exit));
        }
        if deadline.is_some_and(|d| Instant::now() >= d) {
            return Ok(None);
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            _ = call.cancel.cancelled() => {
                let _ = crate::ops::run::run_stop(&host, call.window(), id);
                return Err(IdeError::cancelled());
            }
        }
    }
}

/// What failed before launch (JetBrains' `RunConfigurationBuildErrors`): build errors as
/// `path:line: message`, else the output of before-launch processes that failed.
#[derive(Default)]
pub(crate) struct BuildErrors {
    pub(crate) errors: Vec<String>,
    pub(crate) process_outputs: Vec<String>,
}

impl BuildErrors {
    pub(crate) fn text(&self) -> Option<String> {
        let mut seen = std::collections::HashSet::new();
        let errors: Vec<&String> = self.errors.iter().filter(|e| seen.insert(*e)).collect();
        if !errors.is_empty() {
            return Some(errors.iter().map(|e| e.as_str()).collect::<Vec<_>>().join("\n"));
        }
        let outputs: Vec<&str> = self.process_outputs.iter().map(|o| o.trim()).filter(|o| !o.is_empty()).collect();
        (!outputs.is_empty()).then(|| outputs.join("\n"))
    }
}

/// Runs `config` to its end; `Ok(false)` (with its output recorded) when it failed.
async fn run_to_end(call: &Call, config: RunConfig, errors: &mut BuildErrors) -> IdeResult<bool> {
    let tail = Arc::new(Mutex::new(String::new()));
    let sink = tail.clone();
    let mut config = match resolve_jvm_application(call, config, errors).await? {
        Ok(config) => config,
        Err(reason) => {
            errors.process_outputs.push(reason);
            return Ok(false);
        }
    };
    let _capture = attach_process_capture(&mut config, move |text| {
        let mut t = sink.lock();
        t.push_str(text);
        if t.len() > 2 * MAX_PROCESS_OUTPUT_LENGTH {
            let mut cut = t.len() - MAX_PROCESS_OUTPUT_LENGTH;
            while !t.is_char_boundary(cut) {
                cut += 1;
            }
            t.drain(..cut);
        }
    });
    let emit = crate::ops::Channel::new(|_| {});
    let info = crate::ops::run::run_start(&call.host(), call.window(), config, emit, None).await?;
    let exit = wait_exit(call, info.id, None).await?.flatten();
    if exit == Some(0) {
        return Ok(true);
    }
    let t = tail.lock();
    let start = t.char_indices().rev().nth(MAX_PROCESS_OUTPUT_LENGTH - 1).map_or(0, |(i, _)| i);
    errors.process_outputs.push(t[start..].to_owned());
    Ok(false)
}

/// Run configuration kinds launched as a JVM main class (`JVM_APPLICATION_KINDS` in the UI).
const JVM_APPLICATION_KINDS: [&str; 2] = ["application", "spring-boot"];
const CLASSPATH: &str = "${classpath}";
const TEST_CLASSPATH: &str = "${testClasspath}";
/// The main class of OpenIDEA's JUnit runner (`JUNIT_RUNNER_MAIN` in the UI).
pub(super) const JUNIT_RUNNER: &str = "ai.openidea.junit.Runner";

/// `java` options whose value is the next argument (`parseJavaArgs` in the UI).
pub(super) const JAVA_OPTIONS_WITH_VALUE: [&str; 13] = [
    "-cp",
    "-classpath",
    "--class-path",
    "-p",
    "--module-path",
    "--upgrade-module-path",
    "--add-modules",
    "--add-opens",
    "--add-exports",
    "--add-reads",
    "--patch-module",
    "--limit-modules",
    "--enable-native-access",
];

/// The main class of `java` arguments and which classpath placeholder they use (`Some(true)`:
/// `${testClasspath}`; `None`: an explicit classpath or none).
fn java_main_class(args: &[String]) -> (Option<&str>, Option<bool>) {
    let mut test = None;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-jar" {
            return (None, test);
        }
        if matches!(a, "-cp" | "-classpath" | "--class-path") {
            match args.get(i + 1).map(String::as_str) {
                Some(CLASSPATH) => test = Some(false),
                Some(TEST_CLASSPATH) => test = Some(true),
                _ => {}
            }
            i += 2;
            continue;
        }
        if JAVA_OPTIONS_WITH_VALUE.contains(&a) {
            i += 2;
            continue;
        }
        // `@file` is an argument file of VM options.
        if !a.starts_with(['-', '@']) {
            return (Some(a), test);
        }
        i += 1;
    }
    (None, test)
}

/// `args` with the classpath placeholders replaced and the module path added (`resolveJavaCommand`).
fn resolved_java_args(args: &[String], info: &ide_lsp::jdtls::JavaLaunchInfo) -> Vec<String> {
    let cp = info.class_paths.join(&info.path_list_separator);
    let mut out = Vec::with_capacity(args.len() + 2);
    if !info.module_paths.is_empty() && !args.iter().any(|a| a == "-p" || a == "--module-path") {
        out.push("--module-path".to_owned());
        out.push(info.module_paths.join(&info.path_list_separator));
    }
    out.extend(args.iter().map(|a| if a == CLASSPATH || a == TEST_CLASSPATH { cp.clone() } else { a.clone() }));
    out
}

/// The module (relative to the project root) of a JVM source file: the part before
/// `src/<set>/<language>/` (`jvmModuleDir` without a build model).
fn jvm_module_of(rel: &str) -> Option<String> {
    let rel = rel.replace('\\', "/");
    let parts: Vec<&str> = rel.split('/').collect();
    (0..parts.len().saturating_sub(3)).find_map(|i| {
        (parts[i] == "src" && matches!(parts[i + 2], "java" | "kotlin" | "scala" | "groovy"))
            .then(|| parts[..i].join("/"))
    })
}

/// The module of a configuration saved without one, found from its main class's source
/// (`findJavaModule`): `None` unless exactly one module declares it.
async fn find_java_module(call: &Call, main: &str) -> IdeResult<Option<String>> {
    let outer = main.split('$').next().unwrap_or(main);
    let (pkg, simple) = outer.rsplit_once('.').unwrap_or(("", outer));
    let mut names = vec![format!("{simple}.java"), format!("{simple}.kt")];
    if let Some(stem) = simple.strip_suffix("Kt") {
        names.push(format!("{stem}.kt"));
    }
    let mut modules = std::collections::BTreeSet::new();
    for name in names {
        for path in crate::ops::nav::find_files_named(&call.host(), call.window(), name).await? {
            let path = std::path::PathBuf::from(path);
            if call.is_attached() && !path.starts_with(call.root()) {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&path) else { continue };
            let declared = text
                .lines()
                .map(str::trim)
                .find_map(|l| l.strip_prefix("package "))
                .map(|p| p.trim_end_matches(';').trim())
                .unwrap_or("");
            if declared != pkg {
                continue;
            }
            let rel = path.strip_prefix(call.window_root()).unwrap_or(&path).to_string_lossy().into_owned();
            modules.insert(jvm_module_of(&rel).unwrap_or_default());
        }
    }
    Ok((modules.len() == 1).then(|| modules.into_iter().next().unwrap_or_default()))
}

/// A JVM application configuration ready to start, as the Run tool window launches it:
/// built per its before-launch build policy, with `${classpath}` / `${testClasspath}`, the
/// module path and the module's `java` resolved through jdtls. `Err` says why it cannot start
/// (compile errors are added to `errors`). Other configurations are returned as they are.
pub(crate) async fn resolve_jvm_application(
    call: &Call,
    config: RunConfig,
    errors: &mut BuildErrors,
) -> IdeResult<Result<RunConfig, String>> {
    resolve_jvm_application_with_cancel(call, config, errors, &call.cancel).await
}

async fn resolve_jvm_application_with_cancel(
    call: &Call,
    mut config: RunConfig,
    errors: &mut BuildErrors,
    cancel: &ide_core::CancellationToken,
) -> IdeResult<Result<RunConfig, String>> {
    if !JVM_APPLICATION_KINDS.contains(&config.kind.as_str()) {
        return Ok(Ok(config));
    }
    let (main, test) = java_main_class(&config.args);
    let Some(main) = main.map(str::to_owned) else {
        return Ok(Err(format!("No main class in '{}'", config.name)));
    };
    let selected_pom = config.extras.params.get("mavenPom").filter(|pom| !pom.is_empty()).cloned();
    let module = match (selected_pom.as_deref(), config.extras.module.clone()) {
        (Some(pom), _) => {
            std::path::Path::new(pom).parent().unwrap_or(std::path::Path::new("")).to_string_lossy().into_owned()
        }
        (_, Some(module)) => module,
        (None, None) => match find_java_module(call, &main).await? {
            Some(module) => module,
            None => return Ok(Err(format!("Cannot determine the module for main class '{main}'"))),
        },
    };
    let policy = config.extras.build_policy.unwrap_or_default();
    let host = call.host();
    let mut info = crate::ops::java::resolve_launch(
        &host,
        call.window(),
        std::path::PathBuf::from(selected_pom.as_deref().unwrap_or(&module)),
        test == Some(true),
        policy,
        config.kind == "spring-boot" && test == Some(false),
        false,
        cancel,
        None,
    )
    .await?;
    use ide_lsp::jdtls::JavaBuildStatus;
    if matches!(info.build, Some(JavaBuildStatus::Failed | JavaBuildStatus::WithErrors))
        && policy != ide_run::BuildPolicy::MakeAndContinueOnErrors
    {
        for e in &info.errors {
            errors.errors.push(format!(
                "{}:{}: {}",
                std::path::PathBuf::from(e.path.clone()).display(),
                e.line,
                e.message
            ));
        }
        let reason = if info.build == Some(JavaBuildStatus::Failed) {
            format!("Build failed; '{}' was not started.", config.name)
        } else {
            format!("Build has compile errors; '{}' was not started.", config.name)
        };
        return Ok(Err(reason));
    }
    if test.is_some() && info.class_paths.is_empty() {
        return Ok(Err("The classpath is empty: is the module imported by the Java language server?".to_owned()));
    }
    // JUnit tests: the runner joins the classpath, and the JVM gets what Surefire would give its
    // fork, under the configuration's own settings (`prepareJavaLaunch` in the UI).
    let mut vm_args = Vec::new();
    if main == JUNIT_RUNNER {
        let junit =
            crate::ops::java::java_junit_runner(&host, call.window(), module.clone().into(), info.class_paths).await?;
        info.class_paths = junit.class_paths;
        vm_args = junit.vm_args;
        for (name, value) in junit.env {
            config.env.entry(name).or_insert(value);
        }
        if let Some(dir) = junit.working_directory {
            config.cwd = Some(std::path::PathBuf::from(dir).into());
        }
    }
    let mut args = vm_args;
    args.extend(resolved_java_args(&config.args, &info));
    let command = match (&info.java_exec, config.command.as_str()) {
        (Some(exec), "java") => exec.clone(),
        _ => config.command.clone(),
    };
    config.extras.module = Some(module);
    Ok(Ok(RunConfig { command, args, ..config }))
}

/// The configuration's before-launch tasks, as the Run tool window runs them; returns why
/// the launch is aborted, if it is. Tool windows are not activated.
pub(crate) async fn before_launch(
    call: &Call,
    config: &RunConfig,
    configs: &[RunConfig],
    chain: &mut Vec<String>,
    errors: &mut BuildErrors,
) -> IdeResult<Option<String>> {
    chain.push(config.id.clone());
    for task in &config.extras.before_launch {
        let target = task.target.as_str();
        let (label, failure) = match task.kind.as_str() {
            "build" | "buildModule"
                if JVM_APPLICATION_KINDS.contains(&config.kind.as_str())
                    && config.extras.params.get("mavenPom").is_some_and(|pom| !pom.is_empty()) =>
            {
                let label = if task.kind == "build" { "Build Project" } else { "Build Module" };
                let failure = if task.kind == "buildModule" && config.extras.module.as_deref() != Some(target) {
                    Some("The Build Module task uses a different module".to_owned())
                } else {
                    let mut build = config.clone();
                    build.extras.build_policy = Some(ide_run::BuildPolicy::Make);
                    let cancel = call.cancel.child_token();
                    let result = tokio::time::timeout(
                        BEFORE_LAUNCH_BUILD_TIMEOUT,
                        resolve_jvm_application_with_cancel(call, build, errors, &cancel),
                    )
                    .await;
                    match result {
                        Ok(Ok(result)) => result.err(),
                        Ok(Err(e)) if e.kind == ide_core::error::ErrorKind::Cancelled => return Err(e),
                        Ok(Err(e)) => Some(e.message),
                        Err(_) => {
                            cancel.cancel();
                            Some("The build timed out".to_owned())
                        }
                    }
                };
                (label.to_owned(), failure)
            }
            "build" => {
                let console = Arc::new(Mutex::new(String::new()));
                let deadline = Instant::now() + BEFORE_LAUNCH_BUILD_TIMEOUT;
                let target = super::build::whole_project(call);
                let failure = match build_once(call, BuildKind::Build, target, deadline, &console).await {
                    Ok(Some(r)) => {
                        for m in r.messages.iter().filter(|m| m.severity == Severity::Error) {
                            errors.errors.push(match (&m.path, m.range) {
                                (Some(p), Some(r)) => format!("{}:{}: {}", p.display(), r.start.line + 1, m.text),
                                _ => m.text.clone(),
                            });
                        }
                        (!r.success).then(|| "Build failed".to_owned())
                    }
                    Ok(None) => Some("The build timed out".to_owned()),
                    Err(e) => Some(e.message),
                };
                ("Build Project".to_owned(), failure)
            }
            "run" => {
                let other = configs.iter().find(|c| c.id == target);
                let label = format!("Run '{}'", other.map_or(target, |c| c.name.as_str()));
                let failure = if chain.iter().any(|c| c == target) {
                    Some("The before launch tasks run in a cycle".to_owned())
                } else if let Some(other) = other {
                    let ok = Box::pin(before_launch(call, other, configs, chain, errors)).await?.is_none()
                        && run_to_end(call, other.clone(), errors).await?;
                    (!ok).then(|| format!("'{}' failed", other.name))
                } else {
                    Some(format!("Configuration '{target}' no longer exists"))
                };
                (label, failure)
            }
            "command" => {
                let failure = if target.trim().is_empty() {
                    Some("No command".to_owned())
                } else {
                    let run = RunConfig {
                        id: format!("before-launch:{}:{target}", config.id),
                        name: target.to_owned(),
                        kind: "shell".into(),
                        command: target.to_owned(),
                        args: Vec::new(),
                        cwd: config.cwd.clone(),
                        env: Default::default(),
                        detected: true,
                        is_test: false,
                        debug_adapter: None,
                        allow_parallel: false,
                        extras: Default::default(),
                    };
                    (!run_to_end(call, run, errors).await?).then(|| format!("'{target}' failed"))
                };
                (format!("Run '{target}'"), failure)
            }
            "toolWindow" => continue,
            "tool" => (format!("External tool '{target}'"), Some("External tools cannot run through MCP".to_owned())),
            other => (other.to_owned(), Some(format!("Unknown before launch task '{other}'"))),
        };
        if let Some(failure) = failure {
            chain.pop();
            return Ok(Some(format!("Before launch: {label}: {failure}")));
        }
    }
    chain.pop();
    Ok(None)
}

fn describe_compose_override(config: &RunConfig, out: &mut String, indent: &str) {
    if let Some(pair) = &config.extras.compose_override {
        out.push_str(&format!(
            "\n{indent}Compose override: ports {:?}, run options {:?}",
            pair.ports, pair.run_options
        ));
    }
}

/// The before-launch tasks of `config` as the confirmation lists them, nested ones indented.
fn describe_before_launch(
    config: &RunConfig,
    configs: &[RunConfig],
    depth: usize,
    chain: &mut Vec<String>,
    out: &mut String,
) {
    chain.push(config.id.clone());
    let indent = "  ".repeat(depth + 1);
    for task in &config.extras.before_launch {
        let target = task.target.as_str();
        match task.kind.as_str() {
            "build" => out.push_str(&format!("\n{indent}Build Project")),
            "command" => out.push_str(&format!("\n{indent}Run command: {target}")),
            "run" => match configs.iter().find(|c| c.id == target) {
                Some(other) => {
                    let line = if other.extras.compound.is_empty() { command_line(other) } else { "compound".into() };
                    out.push_str(&format!("\n{indent}Run '{}': {line}", other.name));
                    describe_compose_override(other, out, &indent);
                    if !chain.contains(&other.id) {
                        describe_before_launch(other, configs, depth + 1, chain, out);
                    }
                }
                None => out.push_str(&format!("\n{indent}Run '{target}' (missing)")),
            },
            "toolWindow" => {}
            "tool" => out.push_str(&format!("\n{indent}External tool '{target}'")),
            other => out.push_str(&format!("\n{indent}{other} '{target}'")),
        }
    }
    chain.pop();
}

/// What the user approves for `config` besides its command line: everything else that runs
/// or applies — before-launch tasks, the stored environment (for a configuration made from
/// code, the one of the configuration it derives from), `.env` files, the `envs` overrides
/// (`NODE_OPTIONS`, `PATH`, ...), the stop command and a remote run target.
pub(crate) fn confirmation_detail(
    config: &RunConfig,
    cwd: &str,
    stored_env: &std::collections::BTreeMap<String, String>,
    overrides: &[(String, String)],
    configs: &[RunConfig],
) -> String {
    let mut detail = command_line(config);
    if !cwd.is_empty() {
        detail.push_str(&format!("\nin {cwd}"));
    }
    if let Some(target) = config.extras.target.as_deref().filter(|t| !t.is_empty()) {
        detail.push_str(&format!("\non run target {target}"));
    }
    describe_compose_override(config, &mut detail, "");
    let mut tasks = String::new();
    describe_before_launch(config, configs, 0, &mut Vec::new(), &mut tasks);
    if !tasks.is_empty() {
        detail.push_str(&format!("\nbefore launch:{tasks}"));
    }
    if !config.extras.env_files.is_empty() {
        detail.push_str(&format!("\nenv files: {}", config.extras.env_files.join(", ")));
    }
    if !config.extras.include_system_env {
        detail.push_str("\nwithout the system environment");
    }
    if !stored_env.is_empty() {
        detail.push_str("\nenvironment:");
        for (k, v) in stored_env {
            detail.push_str(&format!("\n  {k}={v}"));
        }
    }
    if !overrides.is_empty() {
        detail.push_str("\nenvironment overrides:");
        for (k, v) in overrides {
            detail.push_str(&format!("\n  {k}={v}"));
        }
    }
    if let Some(stop) = config.extras.stop_command.as_deref().filter(|s| !s.trim().is_empty()) {
        detail.push_str(&format!("\non stop: {stop}"));
    }
    detail
}

pub(crate) fn execution_failed(details: &[Option<String>]) -> IdeError {
    let details: Vec<&str> = details.iter().flatten().map(String::as_str).collect();
    IdeError::invalid(format!("Execution failed: {}", details.join("\n")))
}

pub fn execute_run_configuration() -> Tool {
    Tool::new(
        "execute_run_configuration",
        "Run either an existing run configuration by name or a temporary run configuration created from a code location \
(`filePath` + `line`) in the current project, then wait up to specified timeout for it to finish.

Use this tool with either a configuration name returned by `get_run_configurations`, or with a run point
(`filePath` + `line`) returned by `get_run_configurations(filePath = ...)`.

Optional launch overrides (`programArguments`, `workingDirectory`, `envs`) are applied only for this run and are not persisted.
Do not pass these override parameters unless you explicitly need to change the configured launch values for this run.
Missing/null override parameters keep existing run configuration values unchanged.
For string overrides (`programArguments`, `workingDirectory`), missing/null or empty string (`\"\"`) keeps the existing value unchanged.
Pass a whitespace-only string such as `\" \"` to clear an existing value for this launch.

Pass either `configurationName`, or `filePath` together with `line`. These modes are mutually exclusive.

Behavior:
- When `waitForExit=true`, waits up to `timeout` milliseconds for process termination. If the timeout expires,
  the process keeps running in the background and `exitCode` is omitted from the result.
- When `waitForExit=false`, waits only for the process to start, then returns immediately without applying `timeout`.
- `fullOutputPath` points to a temp file with the full raw output and may continue growing while the process is alive.

Returns the execution result including current output snapshot, optional exit code, and optional `fullOutputPath`.
In OpenIDEA the user is asked first for every call; `programArguments` replace the program's own \
arguments and keep what it runs (the main class and VM options of `java`, the script of `python`, `npm run dev`); the run appears in the Run tool \
window like a run the user started, with its console and Stop; while it is still running, the result carries `runId`, \
which `stop_run` stops; output files are private and deleted after a day.",
        |call| async move {
            let target = execution_target(
                call.opt_str("configurationName")?,
                call.opt_str("filePath")?,
                call.opt_i64("line")?,
            )?;
            let wait = call.flag("waitForExit", true)?;
            // As JetBrains: `timeout` is ignored without waiting, and 0 returns without waiting.
            let limit = if wait { Some(timeout(&call, DEFAULT_TIMEOUT_MS)?) } else { None };
            let envs = call.args.get("envs").filter(|v| !v.is_null()).map(|_| call.str_map("envs")).transpose()?;
            let configs = load_configs(&call).await?;
            let own = own_configs(&call, &configs);
            let mut config = match &target {
                ExecutionTarget::ByName(name) => own
                    .iter()
                    .find(|c| c.name == *name)
                    .cloned()
                    .ok_or_else(|| IdeError::not_found(format!("Run configuration with name '{name}' not found.")))?,
                ExecutionTarget::ByContext(file, line) => {
                    config_from_code_location(&call, own.clone(), file, *line).await?
                }
            };
            let stored_env = config.env.clone();
            let overrides: Vec<(String, String)> = envs.clone().unwrap_or_default();
            apply_overrides(
                &mut config,
                call.root(),
                call.opt_str("programArguments")?,
                call.opt_str("workingDirectory")?,
                envs,
            )?;
            if !config.extras.compound.is_empty() {
                return Err(IdeError::invalid(format!(
                    "`{}` is a compound configuration, which cannot run through MCP; run its configurations ({}) \
one by one",
                    config.name,
                    config.extras.compound.join(", ")
                )));
            }
            let cwd = launch_dir(&call, &mut config);
            let detail = confirmation_detail(&config, &call.display(&cwd), &stored_env, &overrides, &configs);
            call.confirm(&config.name, Some(detail)).await?;

            let mut errors = BuildErrors::default();
            if let Some(reason) = before_launch(&call, &config, &configs, &mut Vec::new(), &mut errors).await? {
                return Err(execution_failed(&[errors.text(), Some(reason)]));
            }
            let resolved = match resolve_jvm_application(&call, config.clone(), &mut errors).await? {
                Ok(resolved) => resolved,
                Err(reason) => return Err(execution_failed(&[errors.text(), Some(reason)])),
            };
            let collector = Arc::new(Mutex::new(OutputCollector::create(&config.name)?));
            let output_path = collector.lock().path.clone();
            let started = if call.has_window() {
                // The window prepares a JVM launch itself, as for the user's Run, and again when its tab reruns:
                // `resolved` only told the caller what stops it.
                config.extras.module = resolved.extras.module;
                start_in_run_window(&call, config, collector.clone()).await
            } else {
                // A project loaded for MCP alone has no Run tool window to show it in.
                let mut config = resolved;
                let sink = collector.clone();
                let _capture = attach_process_capture(&mut config, move |text| sink.lock().append(text));
                let emit = crate::ops::Channel::new(|_| {});
                crate::ops::run::run_start(&call.host(), call.window(), config, emit, None).await
            };
            let info = match started {
                Ok(info) => info,
                Err(e) => {
                    let _ = std::fs::remove_file(&output_path);
                    return Err(execution_failed(&[errors.text(), Some(e.message)]));
                }
            };

            STARTED.lock().insert(info.id);
            let exit = match limit {
                Some(limit) if !limit.is_zero() => wait_exit(&call, info.id, Some(Instant::now() + limit)).await?,
                _ => None,
            };
            if exit.is_some() {
                STARTED.lock().remove(&info.id);
            }
            let c = collector.lock();
            let mut result = Map::new();
            match exit {
                Some(Some(code)) => {
                    result.insert("exitCode".into(), code.into());
                }
                Some(None) => {}
                None => {
                    result.insert("runId".into(), info.id.0.into());
                }
            }
            result.insert("output".into(), c.preview().into());
            // An exited run whose whole output is in `output` needs no file.
            if exit.is_none() || c.truncated {
                result.insert("fullOutputPath".into(), c.path.to_string_lossy().into_owned().into());
            } else {
                let _ = std::fs::remove_file(&c.path);
            }
            Output::json(Value::Object(result))
        },
    )
    .write()
    .param(Param::optional("configurationName", ParamType::String, "Name of the existing run configuration to execute"))
    .param(Param::optional(
        "filePath",
        ParamType::String,
        "File path relative to the project root. Provide together with `line` to create and execute a temporary run \
configuration from code context.",
    ))
    .param(Param::optional(
        "line",
        ParamType::Integer,
        "1-based line number for `filePath`. Provide together with `filePath` and do not combine with \
`configurationName`.",
    ))
    .param(Param::optional("timeout", ParamType::Integer, "Timeout in milliseconds"))
    .param(Param::optional(
        "waitForExit",
        ParamType::Boolean,
        "Whether to wait for process termination. If false, the tool returns immediately after the process starts and \
ignores `timeout`.",
    ))
    .param(Param::optional(
        "programArguments",
        ParamType::String,
        "Optional program arguments override for this launch only. Missing/null or empty string keeps the existing \
value; whitespace-only string clears it.",
    ))
    .param(Param::optional(
        "workingDirectory",
        ParamType::String,
        "Optional working directory override for this launch only. Missing/null or empty string keeps the existing \
value; whitespace-only string clears it.",
    ))
    .param(Param::optional(
        "envs",
        ParamType::StringMap,
        "Optional environment variable overrides for this launch only. Missing/null keeps existing env unchanged; when \
provided, values are merged over existing env.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|a| (*a).to_owned()).collect()
    }

    #[test]
    fn java_arguments_name_the_main_class_and_classpath_placeholder() {
        let run = strings(&["-Xmx1g", "-cp", CLASSPATH, "--add-opens", "a/b=ALL-UNNAMED", "com.example.App", "x"]);
        assert_eq!(java_main_class(&run), (Some("com.example.App"), Some(false)));
        assert_eq!(java_main_class(&strings(&["-classpath", TEST_CLASSPATH, "T"])), (Some("T"), Some(true)));
        assert_eq!(java_main_class(&strings(&["-cp", "lib/*", "Main"])), (Some("Main"), None));
        assert_eq!(java_main_class(&strings(&["-jar", "app.jar"])), (None, None));
        let argfile = strings(&["@opts.vmoptions", "-cp", CLASSPATH, "com.example.App"]);
        assert_eq!(java_main_class(&argfile), (Some("com.example.App"), Some(false)));
    }

    #[test]
    fn resolved_java_arguments_replace_the_placeholder_and_add_the_module_path() {
        let info = ide_lsp::jdtls::JavaLaunchInfo {
            class_paths: vec!["/p/target/classes".into(), "/m2/a.jar".into()],
            module_paths: vec!["/m2/mod.jar".into()],
            path_list_separator: ":".into(),
            ..Default::default()
        };
        assert_eq!(
            resolved_java_args(&strings(&["-cp", CLASSPATH, "App"]), &info),
            strings(&["--module-path", "/m2/mod.jar", "-cp", "/p/target/classes:/m2/a.jar", "App"])
        );
    }

    #[test]
    fn a_source_file_belongs_to_the_module_before_its_source_set() {
        assert_eq!(jvm_module_of("repro-dto/src/main/java/com/example/App.java").as_deref(), Some("repro-dto"));
        assert_eq!(jvm_module_of("src/test/kotlin/AppTest.kt").as_deref(), Some(""));
        assert_eq!(jvm_module_of("scripts/App.java"), None);
    }

    fn config() -> RunConfig {
        RunConfig {
            id: "user:x".into(),
            name: "x".into(),
            kind: "shell".into(),
            command: "prog".into(),
            args: vec!["a".into()],
            cwd: Some(std::path::PathBuf::from("sub").into()),
            env: [("A".to_owned(), "1".to_owned())].into(),
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        }
    }

    #[test]
    fn confirmation_includes_compose_overrides_for_the_run_and_its_prerequisites() {
        let mut c = config();
        c.extras.compose_override =
            Some(ide_run::ComposeOverride { ports: vec!["8100:80".into()], run_options: "--no-deps".into() });
        let mut child = c.clone();
        child.id = "prepare".into();
        child.extras.compose_override.as_mut().unwrap().run_options = "--label stage=setup".into();
        c.extras.before_launch.push(ide_run::BeforeLaunchTask {
            kind: "run".into(),
            target: child.id.clone(),
            ..Default::default()
        });
        let detail = confirmation_detail(&c, "", &Default::default(), &[], &[child]);
        for expected in ["8100:80", "--no-deps", "--label stage=setup"] {
            assert!(detail.contains(expected), "{detail}");
        }
    }

    #[test]
    fn empty_overrides_keep_and_blank_ones_clear() {
        let root = Path::new("/");
        let mut c = config();
        apply_overrides(&mut c, root, Some(String::new()), Some(String::new()), None).unwrap();
        assert_eq!(c, config());
        apply_overrides(&mut c, root, Some(" ".into()), Some(" ".into()), Some(vec![("C".into(), "3".into())]))
            .unwrap();
        assert!(c.args.is_empty());
        assert!(c.cwd.is_none());
        assert_eq!(c.env.keys().collect::<Vec<_>>(), ["A", "C"]);
        apply_overrides(&mut c, root, Some("x 'y z'".into()), None, None).unwrap();
        assert_eq!(c.args, ["x", "y z"]);
    }

    #[test]
    fn execution_targets_are_exclusive() {
        let err = |n: Option<&str>, f: Option<&str>, l| {
            execution_target(n.map(Into::into), f.map(Into::into), l).err().map(|e| e.message)
        };
        assert_eq!(
            err(Some("a"), Some("f"), Some(1)).as_deref(),
            Some("Pass either configurationName or filePath + line, but not both.")
        );
        assert_eq!(
            err(None, Some("f"), None).as_deref(),
            Some("Pass both filePath and line together, or use configurationName.")
        );
        assert_eq!(err(None, None, None).as_deref(), Some("Pass either configurationName or filePath + line."));
        assert!(err(Some("a"), None, None).is_none());
    }
}
