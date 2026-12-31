//! The runs of run configurations: what `list_runs` lists besides the agent tabs
//! ([`super::agent`]), and `read_run_output` and `stop_run` take by `runId`. Every start goes through
//! `ops::run`, which records it here, wherever it runs (this machine, a container, an SSH target).
//! A run's record alone says who started it, whether it runs, how it ended and what it printed.
//! The project keeps the records, so they end with it.

use super::agent::{Actor, Process, timestamp, whole_chars};
use super::output::OutputCollector;
use crate::ops::Emit;
use ide_core::{IdeEvent, IdeResult, RunId, SharedSink};
use ide_run::{OutputChunk, RunConfig, RunInfo};
use parking_lot::Mutex;
use serde_json::{Map, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::SystemTime;

/// Run configuration parameter naming the agent's call ([`AgentCall`]) that has the window start it.
const CALL_PARAM: &str = "mcp.agentCall";
/// Run configuration parameter of a process the IDE runs for itself, without a tab in the Run tool
/// window (`HELPER_PARAM` in the UI): not recorded.
pub const HELPER_PARAM: &str = "mcp.helperRun";
/// Bytes of each run's output kept: its end.
pub const KEPT_OUTPUT: usize = 1 << 20;
/// The longest start of [`KEPT_OUTPUT`] taken for the rest of a line whose start is gone.
const MAX_HALF_LINE: usize = 4096;
/// Finished runs kept.
pub(super) const MAX_FINISHED: usize = 20;

/// The runs of a project, oldest first, and the calls of agents that had its window start some.
#[derive(Default)]
pub struct ConfigRuns {
    runs: Mutex<Vec<Arc<ConfigRun>>>,
    calls: Mutex<HashMap<String, CallStarts>>,
}

/// What an agent's call had the window start.
struct CallStarts {
    /// The call still waits for the window.
    live: bool,
    /// Also gets the output.
    copy: Option<Arc<Mutex<OutputCollector>>>,
    started: Option<Result<RunInfo, String>>,
    /// It started one: any other start with its mark comes from that run's tab (a rerun, selected tests).
    ran: bool,
}

/// An agent's call while it has the window start a configuration.
pub(crate) struct AgentCall<'a> {
    runs: &'a ConfigRuns,
    token: String,
}

impl AgentCall<'_> {
    /// How the last start went.
    pub(crate) fn started(&self) -> Option<Result<RunInfo, String>> {
        self.runs.calls.lock().get_mut(&self.token)?.started.take()
    }
}

impl Drop for AgentCall<'_> {
    fn drop(&mut self) {
        if let Some(call) = self.runs.calls.lock().get_mut(&self.token) {
            (call.live, call.copy) = (false, None);
        }
    }
}

impl ConfigRuns {
    /// Marks `config`, which the window is asked to start, as the agent's.
    pub(crate) fn agent_call(
        &self,
        config: &mut RunConfig,
        copy: Option<Arc<Mutex<OutputCollector>>>,
    ) -> AgentCall<'_> {
        let token = uuid::Uuid::new_v4().simple().to_string();
        config.extras.params.insert(CALL_PARAM.into(), token.clone());
        let starts = CallStarts { live: true, copy, started: None, ran: false };
        self.calls.lock().insert(token.clone(), starts);
        AgentCall { runs: self, token }
    }

    /// The record of a start of `config` in the project at `root`; `None` for a helper process. `by`:
    /// who starts it, when that is certain without the mark of [`Self::agent_call`].
    pub(crate) fn record(
        self: &Arc<Self>,
        root: &Path,
        config: &RunConfig,
        by: Option<Actor>,
    ) -> Option<Arc<ConfigRun>> {
        let params = &config.extras.params;
        if params.contains_key(HELPER_PARAM) {
            return None;
        }
        let calls = self.calls.lock();
        let token = params.get(CALL_PARAM);
        let call = token.and_then(|t| calls.get(t));
        let by = by.unwrap_or_else(|| match (token, call) {
            (_, Some(call)) => match (call.live, call.ran) {
                (true, false) => Actor::Agent,
                (false, true) => Actor::User,
                // Started twice for the call, or after the call gave up waiting.
                _ => Actor::Unknown,
            },
            // From a tab kept since an earlier session.
            (Some(_), None) => Actor::User,
            // The window may start more for a call than what it was asked to: before launch tasks, a build.
            (None, None) if calls.values().any(|c| c.live) => Actor::Unknown,
            (None, None) => Actor::User,
        });
        let copy = call.filter(|_| by == Actor::Agent).and_then(|c| c.copy.clone());
        let state = State {
            process: Process::new(by),
            output: OutputTail::default(),
            last_output_at: None,
            error: None,
            end_told: false,
        };
        Some(Arc::new(ConfigRun {
            config_id: config.id.clone(),
            name: config.name.clone(),
            dir: config.cwd.as_deref().map_or_else(|| root.to_path_buf(), |d| root.join(d)),
            runs: Arc::downgrade(self),
            call: token.cloned(),
            copy,
            state: Mutex::new(state),
        }))
    }

    pub(crate) fn list(&self) -> Vec<Arc<ConfigRun>> {
        self.runs.lock().clone()
    }

    /// Drops the finished runs beyond [`MAX_FINISHED`] that ended first.
    fn prune(&self) {
        let mut runs = self.runs.lock();
        loop {
            let ended = runs.iter().enumerate().filter_map(|(i, r)| Some((r.ended_at()?, i)));
            let ended: Vec<_> = ended.collect();
            match ended.iter().min() {
                Some((_, first)) if ended.len() > MAX_FINISHED => runs.remove(*first),
                _ => return,
            };
        }
    }
}

struct State {
    process: Process,
    output: OutputTail,
    last_output_at: Option<SystemTime>,
    /// Why its target could not run it.
    error: Option<String>,
    /// An agent that stopped it, or waited for it, knows that it ended.
    end_told: bool,
}

/// One run of a configuration.
pub(crate) struct ConfigRun {
    pub config_id: String,
    pub name: String,
    /// Where it runs.
    pub dir: PathBuf,
    runs: Weak<ConfigRuns>,
    call: Option<String>,
    copy: Option<Arc<Mutex<OutputCollector>>>,
    state: Mutex<State>,
}

impl ConfigRun {
    /// The run's output callback, also keeping what it prints.
    pub(crate) fn wrap_output(self: &Arc<Self>, on_output: Emit<OutputChunk>) -> Emit<OutputChunk> {
        let run = self.clone();
        Arc::new(move |chunk: OutputChunk| {
            match &chunk {
                // As JetBrains skips `ProcessOutputType.SYSTEM` (`Process finished…`).
                OutputChunk::System { text } => {
                    if text.trim_start().starts_with(ide_remote::target::CANNOT_RUN) {
                        run.state.lock().error = Some(text.trim().to_owned());
                    }
                }
                OutputChunk::Stdout { text } | OutputChunk::Stderr { text } => {
                    if let Some(copy) = &run.copy {
                        copy.lock().append(text);
                    }
                    let mut s = run.state.lock();
                    s.output.push(text);
                    s.last_output_at = Some(SystemTime::now());
                }
            }
            on_output(chunk);
        })
    }

    /// The run's event sink, also recording its exit.
    pub(crate) fn wrap_sink(self: &Arc<Self>, sink: SharedSink) -> SharedSink {
        let run = self.clone();
        Arc::new(move |event: IdeEvent| {
            if let IdeEvent::RunExited { code, .. } = &event {
                let mut s = run.state.lock();
                s.process.exited(*code);
                s.output.bytes.shrink_to_fit();
                drop(s);
                if let Some(runs) = run.runs.upgrade() {
                    runs.prune();
                }
            }
            sink.emit(event);
        })
    }

    /// Lists the run once it has an id: one that did not start has none.
    pub(crate) fn started(self: &Arc<Self>, result: &IdeResult<RunInfo>) {
        let Some(runs) = self.runs.upgrade() else { return };
        let mut calls = runs.calls.lock();
        if let Some(call) = self.call.as_ref().and_then(|token| calls.get_mut(token)) {
            call.started = Some(result.clone().map_err(|e| e.message));
            call.ran |= result.is_ok();
        }
        drop(calls);
        if let Ok(info) = result {
            self.state.lock().process.run = Some(info.id);
            runs.runs.lock().push(self.clone());
            runs.prune();
        }
    }

    pub(crate) fn id(&self) -> Option<RunId> {
        self.state.lock().process.run
    }

    pub(crate) fn stopping(&self, by: Actor) {
        self.state.lock().process.stop(by);
    }

    fn ended_at(&self) -> Option<SystemTime> {
        self.state.lock().process.ended.map(|(at, _)| at)
    }

    /// Its exit code, if known, once it has ended.
    pub(crate) fn exit(&self) -> Option<Option<i32>> {
        self.state.lock().process.ended.map(|(_, code)| code)
    }

    /// The agent is told that the run has ended.
    pub(crate) fn tell_end(&self) {
        self.state.lock().end_told = true;
    }

    pub(crate) fn end_told(&self) -> bool {
        self.state.lock().end_told
    }

    pub(crate) fn started_by(&self) -> Actor {
        self.state.lock().process.by
    }

    pub(crate) fn log_len(&self) -> u64 {
        self.state.lock().output.len()
    }

    pub(crate) fn read(&self, from: u64, max: usize) -> (String, u64, u64) {
        self.state.lock().output.read(from, max)
    }

    /// The run's state for the agent. `pid`: of its process now.
    pub(crate) fn status(&self, pid: impl Fn(RunId) -> Option<u32>) -> Map<String, Value> {
        let s = self.state.lock();
        let mut out = Map::new();
        if let Some(id) = s.process.run {
            out.insert("runId".into(), id.0.into());
        }
        out.insert("name".into(), self.name.clone().into());
        out.insert("state".into(), s.process.state().into());
        if let Some(pid) = s.process.run.filter(|_| s.process.ended.is_none()).and_then(pid) {
            out.insert("pid".into(), pid.into());
        }
        s.process.describe(&mut out);
        if let Some(error) = &s.error {
            out.insert("error".into(), error.clone().into());
        }
        out.insert("outputLength".into(), s.output.len().into());
        if let Some(at) = s.last_output_at {
            out.insert("lastOutputAt".into(), timestamp(at).into());
        }
        out
    }
}

/// The last [`KEPT_OUTPUT`] bytes of an output. Positions count from its start, so they stay
/// valid while older output is dropped.
#[derive(Default)]
struct OutputTail {
    bytes: VecDeque<u8>,
    dropped: u64,
}

impl OutputTail {
    fn push(&mut self, text: &str) {
        self.bytes.extend(text.as_bytes());
        let excess = self.bytes.len().saturating_sub(KEPT_OUTPUT);
        self.bytes.drain(..excess);
        self.dropped += excess as u64;
    }

    fn len(&self) -> u64 {
        self.dropped + self.bytes.len() as u64
    }

    /// As `AgentRun::read`: at most `max` bytes from `from`, or from the oldest line kept, with where
    /// they start and end.
    fn read(&self, from: u64, max: usize) -> (String, u64, u64) {
        // Half a line, or of a colour code, is left out, not half of an endless one.
        let half = || self.bytes.iter().take(MAX_HALF_LINE).position(|b| *b == b'\n').map_or(0, |i| i as u64 + 1);
        let oldest = self.dropped + if self.dropped > 0 && from <= self.dropped { half() } else { 0 };
        let from = from.clamp(oldest, self.len());
        let start = (from - self.dropped) as usize;
        let end = self.bytes.len().min(start.saturating_add(max));
        let bytes: Vec<u8> = self.bytes.range(start..end).copied().collect();
        let (text, skipped, read) = whole_chars(&bytes);
        (text, from + skipped as u64, from + read as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(id: &str) -> RunConfig {
        serde_json::from_value(serde_json::json!({
            "id": id, "name": id, "kind": "shell", "command": "x", "args": [], "cwd": "web", "env": {},
            "detected": false, "isTest": false, "debugAdapter": null,
        }))
        .unwrap()
    }

    fn start(runs: &Arc<ConfigRuns>, config: &RunConfig, id: u32) -> Arc<ConfigRun> {
        let run = runs.record(Path::new("/p"), config, None).unwrap();
        let (config_id, name) = (config.id.clone(), config.name.clone());
        run.started(&Ok(RunInfo { id: RunId(id), config_id, name, pid: None, running: true, pty: false }));
        run
    }

    fn exit(run: &Arc<ConfigRun>) {
        let sink = run.wrap_sink(Arc::new(|_: IdeEvent| {}));
        sink.emit(IdeEvent::RunExited { run: run.id().unwrap(), code: Some(0) });
    }

    fn ids(runs: &ConfigRuns) -> Vec<u32> {
        runs.list().iter().map(|r| r.id().unwrap().0).collect()
    }

    #[test]
    fn the_runs_that_ended_last_are_kept() {
        let runs: Arc<ConfigRuns> = Arc::default();
        let all: Vec<_> = (1..=40).map(|id| start(&runs, &config("test"), id)).collect();
        assert_eq!(ids(&runs).len(), 40, "a running one is never dropped");
        // The first to start is the last to end.
        all.iter().rev().for_each(exit);
        assert_eq!(ids(&runs), (1..=20).collect::<Vec<_>>());
        exit(&start(&runs, &config("test"), 41));
        assert_eq!(ids(&runs), (1..=19).chain([41]).collect::<Vec<_>>());
    }

    #[test]
    fn a_start_that_failed_and_a_helper_process_are_not_listed() {
        let runs: Arc<ConfigRuns> = Arc::default();
        let run = runs.record(Path::new("/p"), &config("dev"), None).unwrap();
        run.started(&Err(ide_core::IdeError::invalid("no such program")));
        assert!(runs.list().is_empty());
        let mut helper = config("dotnet-task:1");
        helper.extras.params.insert(HELPER_PARAM.into(), "true".into());
        assert!(runs.record(Path::new("/p"), &helper, None).is_none());
    }

    #[test]
    fn a_run_is_an_agents_or_the_users_only_when_that_is_certain() {
        let runs: Arc<ConfigRuns> = Arc::default();
        let by = |config: &RunConfig| runs.record(Path::new("/p"), config, None).unwrap().started_by().as_str();
        let (mut app, mut late) = (config("app"), config("late"));
        assert_eq!(by(&app), "user");
        let call = runs.agent_call(&mut app, None);
        assert_eq!(by(&app), "agent");
        assert_eq!(by(&config("prepare")), "unknown", "the window may start it for the agent, or for the user");
        // A start that failed is tried again; one that ran is not started twice.
        runs.record(Path::new("/p"), &app, None).unwrap().started(&Err(ide_core::IdeError::invalid("no")));
        assert_eq!(by(&app), "agent");
        start(&runs, &app, 1);
        let one_test = RunConfig { id: "context:tests:app".into(), ..app.clone() };
        assert_eq!((by(&app), by(&one_test)), ("unknown", "unknown"));
        drop(call);
        assert_eq!((by(&app), by(&one_test), by(&config("prepare"))), ("user", "user", "user"), "from its tab");
        drop(runs.agent_call(&mut late, None));
        assert_eq!(by(&late), "unknown", "started after the call gave up");
        assert_eq!(Arc::<ConfigRuns>::default().record(Path::new("/p"), &app, None).unwrap().started_by(), Actor::User);
    }

    #[test]
    fn the_first_to_stop_a_run_counts() {
        let runs: Arc<ConfigRuns> = Arc::default();
        let by_agent = start(&runs, &config("a"), 1);
        by_agent.stopping(Actor::Agent);
        by_agent.stopping(Actor::User);
        assert_eq!(by_agent.status(|_| None)["state"], "stopping");
        exit(&by_agent);
        assert_eq!(by_agent.status(|_| None)["state"], "stoppedByAgent");
        let finished = start(&runs, &config("b"), 2);
        exit(&finished);
        finished.stopping(Actor::User);
        assert_eq!(finished.status(|_| None)["state"], "succeeded", "a Stop after the exit changes nothing");
    }

    #[test]
    fn what_is_left_of_a_long_output_starts_with_a_whole_line() {
        let mut out = OutputTail::default();
        out.push("\u{1b}[31mone\ntwo\n");
        out.push(&"x".repeat(KEPT_OUTPUT - 7));
        assert_eq!(out.read(0, 4), ("two\n".into(), 9, 13));
        assert_eq!(out.read(10, 3), ("wo\n".into(), 10, 13), "a later position is taken as it is");
        let mut endless = OutputTail::default();
        endless.push(&("x".repeat(2 * KEPT_OUTPUT) + "\n"));
        assert_eq!(endless.read(0, 4).0, "xxxx", "a line of its own size is no half line");
    }

    #[test]
    fn positions_stay_valid_while_the_start_of_the_output_is_dropped() {
        let mut out = OutputTail::default();
        out.push("héllo\n");
        assert_eq!(out.read(0, 100), ("héllo\n".into(), 0, 7));
        assert_eq!(out.read(2, 100), ("llo\n".into(), 3, 7), "inside a character: from the next one");
        assert_eq!(out.read(0, 2), ("h".into(), 0, 1), "a page ends at a whole character");
        out.push(&"x".repeat(KEPT_OUTPUT));
        assert_eq!(out.len(), KEPT_OUTPUT as u64 + 7);
        let (text, start, end) = out.read(0, 5);
        assert_eq!((text.as_str(), start, end), ("xxxxx", 7, 12), "the oldest output kept");
        out.push("end");
        let end = KEPT_OUTPUT as u64 + 7;
        assert_eq!(out.read(end, 100), ("end".into(), end, end + 3));
        assert_eq!(out.bytes.len(), KEPT_OUTPUT);
        assert!(out.read(u64::MAX, 100).0.is_empty());
    }
}
