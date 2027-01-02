//! `run_command` and the tools that follow its tab up: `wait_for_run`, `read_run_output`,
//! `get_run_status`, `send_run_input`, `stop_run` and `list_runs` (see [`super::agent`]). Three of
//! them take the runs of run configurations too, by `runId` (see [`super::config_runs`]).

use super::agent::{
    Actor, AgentRun, Execution, INTERVENTION_ADVICE, TruncateMode, clean_output, tab_name, truncate_lines,
};
use super::config_runs::KEPT_OUTPUT;
use super::configs::{find_run, own_runs};
use super::output::RUN_PREVIEW_MAX_LENGTH;
use crate::mcp::page::{OFFSET, Page};
use crate::mcp::run::timeout;
use crate::mcp::tool::{Call, Output, Param, ParamType, Tool};
use ide_core::{IdeError, IdeResult};
use serde_json::{Map, Value};
use std::path::PathBuf;
use std::sync::Arc;

const RUN_TIMEOUT_MS: usize = 10_000;
const WAIT_TIMEOUT_MS: usize = 30_000;
const STOP_TIMEOUT_MS: usize = 10_000;
/// Lines of output returned at most, by default (as JetBrains' `execute_terminal_command`).
const DEFAULT_MAX_LINES: usize = 2000;
/// Bytes of the log read for one result at most: all that is kept of a run of a configuration.
const READ_CAP: usize = KEPT_OUTPUT;
/// Lines of output quoted when a name is still running.
const BUSY_TAIL_LINES: usize = 20;

pub(crate) const NAME: &str =
    "Tab name. OpenIDEA shows the tab as `_agent_<name>`; passing the prefixed name works too.";
pub(crate) const SEQUENCE: &str = "\n\nUsing the same name for every command of one task reuses its tab: a name whose command \
has finished starts the next command in the same tab. A name whose command is still running is refused (with that \
command and its last output); stop it with `stop_run` first or use another name. Nothing is stopped implicitly.";
pub(crate) const INTERVENTIONS: &str = "\n\nThe user sees every tab and can type into it, rerun or stop its command, or close \
it. Results then carry `interventions` (for example `User input: …` or `The user reran this command at …`) and \
`advice`: unless the user asked otherwise, stop what you are doing, tell the user you received the intervention and \
wait for their confirmation before you continue.";
pub(crate) const OUTPUT: &str = "\n\nThe command runs on pipes, not a terminal, so programs print plain lines (no progress \
bars). `output` is that text cleaned of escape sequences, at most `maxLinesCount` lines (default 2000): beyond it, \
`truncateMode` START (default) keeps the end, END the start, MIDDLE both ends, NONE everything, with a \
`<<<...content truncated...>>>` line where lines were left out and `truncatedLines` saying how many. `outputStart` \
and `nextOffset` are positions in the tab's raw output log; pass `nextOffset` as `offset` to read on.";
pub(crate) const MAX_LINES: &str = "Lines of output to return at most (default 2000)";
pub(crate) const TRUNCATE_MODE: &str = "Which lines to leave out beyond maxLinesCount: START (default, keeps the end), END \
(keeps the start), MIDDLE (keeps both ends) or NONE";
/// `list_runs`: tabs returned by default, and characters of each command, enough to tell them apart.
const LIST_LIMIT: usize = 10;
const LIST_COMMAND_CHARS: usize = 80;
const LIST_STATES: [(&str, &[&str]); 3] = [
    ("running", &["starting", "running", "stopping"]),
    ("idle", &["succeeded", "failed", "crashed", "stoppedByAgent", "stoppedByUser", "startFailed"]),
    ("error", &["failed", "crashed", "startFailed"]),
];

fn find(call: &Call) -> IdeResult<Arc<AgentRun>> {
    let name = tab_name(&call.str("name")?)?;
    call.host()
        .mcp_agent_runs
        .get(call.window_root(), &name)
        .ok_or_else(|| IdeError::not_found(format!("no agent tab named `{name}` (see list_runs)")))
}

/// `status` of `run`, with interventions not told yet.
fn result(call: &Call, run: &AgentRun, extra: Map<String, Value>) -> IdeResult<Output> {
    let mut out = run.status();
    if call.is_attached() {
        out.insert("workingDirectory".into(), call.display(&working_directory(call, &out)).into());
    }
    out.extend(extra);
    let interventions = run.take_interventions();
    if !interventions.is_empty() {
        out.insert("interventions".into(), interventions.into());
        out.insert("advice".into(), INTERVENTION_ADVICE.into());
    }
    Output::json(Value::Object(out))
}

/// Where a tab with this `status` runs: its record goes by the window's project.
fn working_directory(call: &Call, status: &Map<String, Value>) -> PathBuf {
    call.window_root().join(status["workingDirectory"].as_str().unwrap_or_default())
}

/// The output from `from` as the agent reads it: cleaned, then cut to `maxLinesCount` lines
/// as `truncateMode` says. `read` gives at most so many bytes of a log of `len`, from a position.
fn output_view(
    call: &Call,
    len: u64,
    read: impl FnOnce(u64, usize) -> IdeResult<(String, u64, u64)>,
    from: u64,
) -> IdeResult<Map<String, Value>> {
    let max_lines = match call.opt_i64("maxLinesCount")? {
        Some(n) if n < 1 => return Err(IdeError::invalid("maxLinesCount must be > 0")),
        Some(n) => n as usize,
        None => DEFAULT_MAX_LINES,
    };
    let mode = match call.opt_str("truncateMode")? {
        Some(name) => TruncateMode::parse(&name)
            .ok_or_else(|| IdeError::invalid("truncateMode must be START, MIDDLE, END or NONE"))?,
        None => TruncateMode::Start,
    };
    let from = from.min(len);
    // A long output is read from the end that stays.
    let start = if mode == TruncateMode::Start && len - from > READ_CAP as u64 { len - READ_CAP as u64 } else { from };
    let (raw, start, end) = read(start, READ_CAP)?;
    let (text, truncated) = truncate_lines(&clean_output(&raw), max_lines, mode);
    let mut out = Map::new();
    out.insert("output".into(), text.into());
    if truncated > 0 {
        out.insert("truncatedLines".into(), truncated.into());
    }
    out.insert("outputStart".into(), start.into());
    out.insert("nextOffset".into(), end.into());
    Ok(out)
}

fn tab_output(call: &Call, run: &AgentRun, from: u64) -> IdeResult<Map<String, Value>> {
    output_view(call, run.log_len(), |from, max| run.read(from, max), from)
}

fn deadline(call: &Call, default: usize) -> IdeResult<tokio::time::Instant> {
    Ok(tokio::time::Instant::now() + timeout(call, default)?)
}

fn pattern(call: &Call) -> IdeResult<Option<regex_lite::Regex>> {
    call.opt_str("pattern")?
        .filter(|p| !p.is_empty())
        .map(|p| regex_lite::Regex::new(&p).map_err(|e| IdeError::invalid(format!("invalid pattern: {e}"))))
        .transpose()
}

fn offset(call: &Call, name: &str) -> IdeResult<Option<u64>> {
    match call.opt_i64(name)? {
        Some(n) if n < 0 => Err(IdeError::invalid(format!("{name} must not be negative"))),
        n => Ok(n.map(|n| n as u64)),
    }
}

pub(crate) fn busy(run: &AgentRun) -> IdeError {
    let tail = run.tail(run.process_offset(), BUSY_TAIL_LINES, RUN_PREVIEW_MAX_LENGTH).map(|t| t.0).unwrap_or_default();
    IdeError::invalid(format!(
        "`{}` is still running `{}`. Stop it with stop_run first, or use another name.\nLast output:\n{}",
        run.name,
        run.command(),
        clean_output(&tail).trim_end()
    ))
}

/// A command to start in an agent tab: [`start_in_tab`].
pub(crate) struct Tab {
    /// What the confirmation dialog is titled with.
    pub subject: String,
    /// The tab's name, with its prefix.
    pub name: String,
    /// The command line the tab shows and records.
    pub command: String,
    /// What the confirmation dialog says the command does.
    pub detail: String,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub execution: Execution,
    /// Added to the result.
    pub extra: Map<String, Value>,
}

/// The rest of `run_command`: asks the user, starts `tab` in the Run tool window and waits as
/// the `timeout` and `pattern` arguments say. Refused while the tab's command runs.
pub(crate) async fn start_in_tab(call: &Call, tab: Tab, default_timeout_ms: usize) -> IdeResult<Output> {
    let name = tab.name.clone();
    let deadline = deadline(call, default_timeout_ms)?;
    let ready = pattern(call)?;
    let host = call.host();
    let runs = &host.mcp_agent_runs;
    if let Some(run) = runs.get(call.window_root(), &name).filter(|r| r.running()) {
        return Err(busy(&run));
    }
    call.confirm(&tab.subject, Some(tab.detail)).await?;
    let shown_cwd = crate::mcp::tool::shown(call.window_root(), &tab.cwd);
    let target = tab.execution.target();
    let run = runs
        .prepare(call.window_root(), call.window(), &name, &tab.command, &shown_cwd, tab.execution)
        .map_err(|r| busy(&r))?;
    let request = ide_core::event::McpUiRequest::AgentRun {
        name: name.clone(),
        command: tab.command,
        cwd: tab.cwd.into(),
        env: tab.env.into_iter().collect(),
        target,
    };
    if let Err(e) = call.ask(request).await {
        let error = run.start_error();
        runs.abandon(&run);
        return Err(match error {
            Some(error) => IdeError::invalid(format!("`{name}` did not start: {error}")),
            None => e,
        });
    }
    if let Some(error) = run.start_error() {
        return Err(IdeError::invalid(format!("`{name}` did not start: {error}")));
    }
    let from = run.process_offset();
    let end = run.wait(deadline, ready.as_ref(), from, &call.cancel).await?;
    let mut extra = tab_output(call, &run, from)?;
    extra.insert("waitEnded".into(), end.as_str().into());
    extra.extend(tab.extra);
    result(call, &run, extra)
}

pub fn run_command() -> Tool {
    Tool::new(
        "run_command",
        &format!(
            "Runs a shell command line in a new or reused tab of OpenIDEA's Run tool window, with the shell of \
Settings › Tools › Terminal. Needs the project open in a window. The user is asked first (unless the IDE runs tools without \
confirmation). Waits up to `timeout` milliseconds (default {RUN_TIMEOUT_MS}) for the command to finish, or until its \
output matches `pattern`; a command still running then keeps running, and `wait_for_run`, `read_run_output`, \
`get_run_status`, `send_run_input` and `stop_run` follow it up by name. A server, watcher or app never finishes: to \
start one, pass `pattern` for the line it prints once ready (e.g. `Listening on|Started .* in|ready in`) rather than \
a long `timeout`, so the call returns as soon as it is up. Returns the tab's status (`state`: starting, running, stopping, succeeded, failed, \
crashed, stoppedByAgent, stoppedByUser or startFailed; `exitCode`; `crash` with the signal or exception of a crashed \
process) and its output so far.{OUTPUT}{SEQUENCE}{INTERVENTIONS}"
        ),
        |call| async move {
            call.needs_window()?;
            let name = tab_name(&call.str("name")?)?;
            let command = call.str("command")?;
            if command.trim().is_empty() {
                return Err(IdeError::invalid("command must not be empty"));
            }
            let cwd = match call.opt_str("workingDirectory")?.filter(|d| !d.trim().is_empty()) {
                Some(dir) => {
                    let path = call.resolve_inside(&dir)?;
                    if !path.is_dir() {
                        return Err(IdeError::not_found(format!("workingDirectory {} is not a directory", dir)));
                    }
                    path
                }
                None => call.root().to_path_buf(),
            };
            let env = call.args.get("envs").filter(|v| !v.is_null()).map(|_| call.str_map("envs")).transpose()?;
            let shown_cwd = call.display(&cwd);
            let mut detail = format!(
                "{command}\n\nTab: {name}\nWorking directory: {}",
                if shown_cwd.is_empty() { ".".to_owned() } else { shown_cwd.clone() }
            );
            for (key, value) in env.iter().flatten() {
                detail.push_str(&format!("\n{key}={value}"));
            }
            let tab = Tab {
                subject: name.clone(),
                name,
                command,
                detail,
                cwd,
                env: env.unwrap_or_default(),
                execution: Execution::Host,
                extra: Map::new(),
            };
            start_in_tab(&call, tab, RUN_TIMEOUT_MS).await
        },
    )
    .write()
    .param(Param::required("name", ParamType::String, NAME))
    .param(Param::required(
        "command",
        ParamType::String,
        "Shell command line, e.g. `npm test -- --watch=false` or `cargo build && ./target/debug/app`",
    ))
    .param(Param::optional(
        "workingDirectory",
        ParamType::String,
        "Directory inside the project to run in, relative to the project root; default: the project root",
    ))
    .param(Param::optional("envs", ParamType::StringMap, "Environment variables added for this command"))
    .param(Param::optional(
        "timeout",
        ParamType::Integer,
        "Milliseconds to wait for the command to finish before returning (0 returns once it started); the command \
keeps running after it",
    ))
    .param(Param::optional(
        "pattern",
        ParamType::String,
        "Regular expression that ends the wait when the command's output matches it: the ready line of a server or \
watcher. `waitEnded` is then `matched`",
    ))
    .param(Param::optional("maxLinesCount", ParamType::Integer, MAX_LINES))
    .param(Param::optional("truncateMode", ParamType::String, TRUNCATE_MODE))
}

pub fn wait_for_run() -> Tool {
    Tool::new(
        "wait_for_run",
        &format!(
            "Waits until the command of an agent tab finishes, its output matches `pattern`, the user intervenes, or \
`timeout` milliseconds pass (default {WAIT_TIMEOUT_MS}). Cancelling the wait leaves the command running. Returns \
`waitEnded` (exited, matched, userIntervened or timedOut), the tab's status and the output since `offset`. Use \
`pattern` to wait for a server to be ready, e.g. `Listening on|Started .* in`.{OUTPUT}{INTERVENTIONS}"
        ),
        |call| async move {
            let run = find(&call)?;
            let deadline = deadline(&call, WAIT_TIMEOUT_MS)?;
            let pattern = pattern(&call)?;
            let from = offset(&call, "offset")?.unwrap_or_else(|| run.process_offset());
            let end = run.wait(deadline, pattern.as_ref(), from, &call.cancel).await?;
            let mut extra = tab_output(&call, &run, from)?;
            extra.insert("waitEnded".into(), end.as_str().into());
            result(&call, &run, extra)
        },
    )
    .param(Param::required("name", ParamType::String, NAME))
    .param(Param::optional("timeout", ParamType::Integer, "Milliseconds to wait at most"))
    .param(Param::optional(
        "pattern",
        ParamType::String,
        "Regular expression to wait for in the output after `offset` (as the command wrote it)",
    ))
    .param(Param::optional(
        "offset",
        ParamType::Integer,
        "Where in the tab's output log to start: a `nextOffset` from an earlier result. Default: where the current \
command's output starts",
    ))
    .param(Param::optional("maxLinesCount", ParamType::Integer, MAX_LINES))
    .param(Param::optional("truncateMode", ParamType::String, TRUNCATE_MODE))
}

pub fn read_run_output() -> Tool {
    Tool::new(
        "read_run_output",
        &format!(
            "Reads the output log of an agent tab, which goes on across the commands and reruns of the tab: from \
`offset` (a `nextOffset` from an earlier result), or from its start. Also returns the tab's status.

Pass `runId` instead of `name` to read a run of a run configuration that `list_runs` shows, such as a server the user \
started. Its last {} KiB are kept: where older output is gone, `outputStart` is past `offset`.{OUTPUT}{INTERVENTIONS}",
            KEPT_OUTPUT >> 10
        ),
        |call| async move {
            if let Some(id) = call.opt_i64("runId")? {
                return read_configuration_run(&call, id);
            }
            let run = find(&call)?;
            let from = offset(&call, "offset")?.unwrap_or(0);
            let extra = tab_output(&call, &run, from)?;
            result(&call, &run, extra)
        },
    )
    .param(Param::optional("name", ParamType::String, NAME))
    .param(Param::optional("runId", ParamType::Integer, "`runId` from `list_runs`, instead of `name`"))
    .param(Param::optional("offset", ParamType::Integer, "Where in the log to read from"))
    .param(Param::optional("maxLinesCount", ParamType::Integer, MAX_LINES))
    .param(Param::optional("truncateMode", ParamType::String, TRUNCATE_MODE))
}

/// `read_run_output` for a run of a run configuration, whoever started it.
fn read_configuration_run(call: &Call, id: i64) -> IdeResult<Output> {
    refuse_name(call)?;
    let run = find_run(call, id)?;
    let host = call.host();
    let from = offset(call, "offset")?.unwrap_or(0);
    // Before the output: with a run that has ended, the output is whole.
    let mut out = run.status(|id| host.processes.pid(id));
    out.insert("workingDirectory".into(), call.display(&run.dir).into());
    out.extend(output_view(call, run.log_len(), |from, max| Ok(run.read(from, max)), from)?);
    Output::json(Value::Object(out))
}

/// A run is named by its tab or by its `runId`.
fn refuse_name(call: &Call) -> IdeResult<()> {
    if call.opt_str("name")?.is_some() {
        return Err(IdeError::invalid("pass either `name` or `runId`, not both"));
    }
    Ok(())
}

pub fn get_run_status() -> Tool {
    Tool::new(
        "get_run_status",
        &format!(
            "Returns the status of an agent tab: its command, `state` (starting, running, stopping, succeeded, \
failed, crashed, stoppedByAgent, stoppedByUser or startFailed), `startedBy` (agent, or user when the user reran \
it), times, `exitCode`, `crash`, `outputLength`, `lastOutputAt` (a running command silent for long may be waiting \
for input) and `tabClosedAt` when the user closed the tab.{INTERVENTIONS}"
        ),
        |call| async move {
            let run = find(&call)?;
            result(&call, &run, Map::new())
        },
    )
    .param(Param::required("name", ParamType::String, NAME))
}

pub fn list_runs() -> Tool {
    Tool::new(
        "list_runs",
        "Lists the agent tabs of the project (those started by `run_command`) and the runs of its run \
configurations: the running ones, then the finished ones, each newest first, with name, state, exit code and times. A \
tab has the start of its `command`; `get_run_status` gives its whole status. A run of a configuration has `runId`, \
`pid` while it runs here, and `startedBy`: `agent`, `user` or, when that is not certain, `unknown`. `read_run_output` \
reads either. Look here before you start a server: when the user already runs it, read its output instead, and leave it \
running (`stop_run` stops only what an agent started). Debug sessions are in `xdebug_get_debugger_status`.",
        |call| async move {
            let page = Page::of(&call, LIST_LIMIT)?;
            let paths = crate::mcp::search::PathScope::of(&call)?;
            let wanted = call.opt_str("state")?.filter(|s| s != "all");
            let states = match wanted.as_deref() {
                None => None,
                Some(s) => Some(match LIST_STATES.iter().find(|(group, _)| *group == s) {
                    Some((_, states)) => states.to_vec(),
                    None if LIST_STATES[1].1.contains(&s) || LIST_STATES[0].1.contains(&s) => vec![s],
                    None => {
                        return Err(IdeError::invalid(format!(
                            "unknown state `{s}`: all, running, idle, error, or one of the states of get_run_status"
                        )));
                    }
                }),
            };
            let host = call.host();
            let tabs = host.mcp_agent_runs.list(call.window_root());
            let tabs = tabs
                .iter()
                .rev()
                .map(|r| r.status())
                // A tab belongs where its command runs.
                .filter(|s| paths.matches_dir(&working_directory(&call, s)))
                .map(|s| brief(s, &TAB_FIELDS));
            let runs = own_runs(&call);
            let runs = runs
                .iter()
                .rev()
                .filter(|r| paths.is_unset() || paths.matches_dir(&r.dir))
                .map(|r| brief(r.status(|id| host.processes.pid(id)), &RUN_FIELDS));
            let is = |s: &Map<String, Value>, states: &[&str]| s["state"].as_str().is_some_and(|v| states.contains(&v));
            let mut runs: Vec<_> =
                newest_first(tabs, runs).filter(|s| states.as_ref().is_none_or(|states| is(s, states))).collect();
            // However many ended since: what still runs is on the first page.
            runs.sort_by_key(|s| !is(s, LIST_STATES[0].1));
            let runs: Vec<Value> = runs.into_iter().map(Value::Object).collect();
            let mut out = Map::new();
            let runs = page.take(runs, &mut out);
            out.insert("runs".into(), runs.into());
            Output::json(Value::Object(out))
        },
    )
    .param(Param::optional(
        "state",
        ParamType::String,
        "all (default), running, idle (not running), error (failed, crashed, startFailed), or one state",
    ))
    .param(crate::mcp::search::paths_param())
    .param(Param::optional("limit", ParamType::Integer, "Tabs and runs to return at most (default 10)"))
    .param(Param::optional("offset", ParamType::Integer, OFFSET))
}

const TAB_FIELDS: [&str; 9] =
    ["name", "state", "command", "exitCode", "crash", "error", "startedAt", "endedAt", "tabClosedAt"];
const RUN_FIELDS: [&str; 10] =
    ["runId", "name", "state", "pid", "startedBy", "exitCode", "crash", "error", "startedAt", "endedAt"];

/// A tab or run in `list_runs`: what tells it apart and how it went, the command cut short.
fn brief(mut status: Map<String, Value>, fields: &[&str]) -> Map<String, Value> {
    let mut out = Map::new();
    for key in fields {
        if let Some(v) = status.remove(*key) {
            out.insert((*key).into(), v);
        }
    }
    if let Some(Value::String(command)) = out.get_mut("command")
        && command.chars().count() > LIST_COMMAND_CHARS
    {
        *command = format!("{}…", command.chars().take(LIST_COMMAND_CHARS).collect::<String>());
    }
    out
}

/// `tabs` and `runs`, each newest first, as one such list. A tab keeps its place among the tabs when its
/// name runs another command.
fn newest_first(
    tabs: impl Iterator<Item = Map<String, Value>>,
    runs: impl Iterator<Item = Map<String, Value>>,
) -> impl Iterator<Item = Map<String, Value>> {
    let (mut tabs, mut runs) = (tabs.peekable(), runs.peekable());
    std::iter::from_fn(move || {
        // A tab about to start has no time yet.
        let at = |s: &Map<String, Value>| s.get("startedAt").and_then(Value::as_str).map(str::to_owned);
        let run_first = match (tabs.peek(), runs.peek()) {
            (Some(tab), Some(run)) => at(tab).is_some_and(|tab| Some(tab) < at(run)),
            (tab, _) => tab.is_none(),
        };
        if run_first { runs.next() } else { tabs.next() }
    })
}

/// What a key does to a command on pipes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Key {
    /// Writes this text to its input.
    Text(&'static str),
    /// Ctrl+C: stops it, as `stop_run` does.
    Interrupt,
    /// Ctrl+D: ends its input.
    EndOfInput,
}

fn key(name: &str) -> IdeResult<Key> {
    Ok(match name.trim().to_ascii_lowercase().replace(' ', "").as_str() {
        "enter" | "return" => Key::Text("\n"),
        "tab" => Key::Text("\t"),
        "ctrl+c" => Key::Interrupt,
        "ctrl+d" => Key::EndOfInput,
        "escape" | "esc" | "backspace" | "ctrl+z" | "ctrl+\\" | "ctrl+l" | "up" | "down" | "left" | "right" => {
            return Err(IdeError::invalid(format!(
                "`{name}` is a terminal key, and the command runs on pipes, not a terminal: send text and Enter, \
Ctrl+C to stop it or Ctrl+D to end its input"
            )));
        }
        _ => return Err(IdeError::invalid(format!("unknown key `{name}`"))),
    })
}

pub fn send_run_input() -> Tool {
    Tool::new(
        "send_run_input",
        "Writes to the input of the running command of an agent tab, which runs on pipes: `text` as it is, then \
`keys` in order: Enter (a line break), Tab, Ctrl+C (stops the command, as `stop_run` does) and Ctrl+D (ends its \
input). Terminal keys (arrows, Escape, Backspace, Ctrl+Z…) are refused. To answer a prompt, pass the answer as \
`text` and `keys: [\"Enter\"]`. The user sees the command's output in the tab. Returns the tab's status.",
        |call| async move {
            let run = find(&call)?;
            let text = call.opt_str("text")?.unwrap_or_default();
            let keys = call.str_list("keys")?.iter().map(|k| key(k)).collect::<IdeResult<Vec<_>>>()?;
            if text.is_empty() && keys.is_empty() {
                return Err(IdeError::invalid("pass `text`, `keys` or both"));
            }
            let id = run.live_process().ok_or_else(|| IdeError::invalid(format!("`{}` is not running", run.name)))?;
            call.require_trust()?;
            let host = call.host();
            let mut data = text;
            for key in keys {
                match key {
                    Key::Text(text) => data.push_str(text),
                    Key::EndOfInput | Key::Interrupt => {
                        if !data.is_empty() {
                            host.processes.write_stdin(id, &std::mem::take(&mut data))?;
                        }
                        if key == Key::EndOfInput {
                            crate::ops::run::run_close_stdin(&host, id)?;
                        } else {
                            run.agent_stopping();
                            crate::ops::run::run_stop(&host, &run.window(), id)?;
                            break;
                        }
                    }
                }
            }
            if !data.is_empty() {
                host.processes.write_stdin(id, &data)?;
            }
            result(&call, &run, Map::new())
        },
    )
    .write()
    .param(Param::required("name", ParamType::String, NAME))
    .param(Param::optional("text", ParamType::String, "Text to type"))
    .param(Param::optional("keys", ParamType::StringList, "Keys to press after `text`"))
}

pub fn stop_run() -> Tool {
    Tool::new(
        "stop_run",
        &format!(
            "Stops the running command of an agent tab, the way the Run tool window's Stop does: it asks the \
process tree to exit and, with `force`, kills it. Waits up to `timeout` milliseconds (default {STOP_TIMEOUT_MS}) \
for it to end and returns the tab's status (`stoppedByAgent` once it ended). A process that ignores the request \
keeps `stopping`: call again with `force`. The tab stays open with its output.

Pass `runId` instead of `name` to stop a run of a run configuration that an agent started, such as one \
`execute_run_configuration` left running; the result is its `state` (`stopped` or `stopping`) and `exitCode` when it \
has one. Any other run (`startedBy` in `list_runs`) is the user's to stop: it is refused."
        ),
        |call| async move {
            if let Some(id) = call.opt_i64("runId")? {
                return stop_configuration_run(&call, id).await;
            }
            let run = find(&call)?;
            let id = run.live_process().ok_or_else(|| IdeError::invalid(format!("`{}` is not running", run.name)))?;
            let force = call.flag("force", false)?;
            let deadline = deadline(&call, STOP_TIMEOUT_MS)?;
            let host = call.host();
            run.agent_stopping();
            crate::ops::run::run_stop(&host, &run.window(), id)?;
            if force {
                // A second Stop kills the tree.
                crate::ops::run::run_stop(&host, &run.window(), id)?;
            }
            let end = run.wait(deadline, None, run.log_len(), &call.cancel).await?;
            let mut extra = Map::new();
            extra.insert("waitEnded".into(), end.as_str().into());
            result(&call, &run, extra)
        },
    )
    .write()
    .param(Param::optional("name", ParamType::String, NAME))
    .param(Param::optional(
        "runId",
        ParamType::Integer,
        "`runId` from `execute_run_configuration` or `list_runs`, instead of `name`",
    ))
    .param(Param::optional("force", ParamType::Boolean, "Kill the process tree instead of asking it to exit"))
    .param(Param::optional("timeout", ParamType::Integer, "Milliseconds to wait for the command to end"))
}

/// `stop_run` for a run of a run configuration that an agent started (#6127).
async fn stop_configuration_run(call: &Call, raw: i64) -> IdeResult<Output> {
    use super::configs::{run_by_id, stopping, wait_exit};
    refuse_name(call)?;
    let host = call.host();
    let missing =
        || IdeError::not_found(format!("no run {raw} started by execute_run_configuration still runs (see list_runs)"));
    let id = u32::try_from(raw).ok().map(ide_core::RunId).ok_or_else(missing)?;
    let run = run_by_id(&host, id).filter(|r| !r.end_told()).ok_or_else(missing)?;
    if run.started_by() != Actor::Agent {
        let own = own_runs(call).iter().any(|r| r.id() == Some(id));
        let who = if run.started_by() == Actor::User { "the user started" } else { "it is not certain who started" };
        return Err(if own {
            IdeError::invalid(format!(
                "{who} run {raw} (`{}`): `stop_run` stops only what an agent started. Ask the user to stop it.",
                run.name
            ))
        } else {
            missing()
        });
    }
    let deadline = std::time::Instant::now() + timeout(call, STOP_TIMEOUT_MS)?;
    if run.exit().is_none() {
        stopping(&host, id, Actor::Agent);
        crate::ops::run::run_stop(&host, call.window(), id)?;
        if call.flag("force", false)? {
            // A second Stop kills the tree.
            crate::ops::run::run_stop(&host, call.window(), id)?;
        }
    }
    let exit = wait_exit(call, &run, Some(deadline)).await?;
    if exit.is_some() {
        run.tell_end();
    }
    let mut out = Map::new();
    out.insert("runId".into(), id.0.into());
    out.insert("state".into(), if exit.is_some() { "stopped" } else { "stopping" }.into());
    if let Some(Some(code)) = exit {
        out.insert("exitCode".into(), code.into());
    }
    Output::json(Value::Object(out))
}

pub fn tools() -> Vec<Tool> {
    vec![run_command(), wait_for_run(), read_run_output(), get_run_status(), send_run_input(), stop_run(), list_runs()]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listed_tabs_are_brief_and_their_commands_cut_short() {
        let status = serde_json::json!({
            "name": "_agent_build", "state": "failed", "command": "x".repeat(100), "exitCode": 1,
            "workingDirectory": "", "outputLength": 9, "startedBy": "agent",
        });
        let Value::Object(status) = status else { unreachable!() };
        let brief = Value::Object(brief(status, &TAB_FIELDS));
        assert_eq!(brief["command"].as_str().unwrap(), format!("{}…", "x".repeat(LIST_COMMAND_CHARS)));
        assert_eq!(
            (&brief["name"], &brief["state"], &brief["exitCode"]),
            (&"_agent_build".into(), &"failed".into(), &1.into())
        );
        assert!(brief.get("outputLength").is_none() && brief.get("workingDirectory").is_none());
    }

    #[test]
    fn keys_are_what_pipes_can_take() {
        assert_eq!(key(" enter ").unwrap(), Key::Text("\n"));
        assert_eq!(key("Ctrl+C").unwrap(), Key::Interrupt);
        assert_eq!(key("ctrl+d").unwrap(), Key::EndOfInput);
        assert!(key("Up").unwrap_err().message.contains("runs on pipes"));
        assert!(key("F13").unwrap_err().message.contains("unknown key"));
    }
}
