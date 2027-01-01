//! In-memory debug adapter shared by tests and benchmarks.

use super::*;
use crate::adapter::LaunchFuture;
use base64::Engine;
use ide_core::IdeEvent;
use ide_jsonrpc::framing;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

pub(super) type Log = Arc<Mutex<Vec<Value>>>;

#[derive(Clone)]
pub(super) struct Script {
    /// Send a `runInTerminal` reverse request when `launch` arrives.
    pub(super) run_in_terminal: Option<Vec<String>>,
    /// The `env` of that request.
    pub(super) run_in_terminal_env: Value,
    /// This long after `launch`, send `exited` with this code (when set), then `terminated`.
    pub(super) end_after_launch: Option<(Duration, Option<i32>)>,
    /// Make Evaluate return array references so Java statement assignment can address them.
    pub(super) java_assignment_values: bool,
    /// Continue thread 1 while the request is in flight and wait for the test to release the reply.
    pub(super) java_resume_during_request: Option<(&'static str, Arc<tokio::sync::Notify>)>,
    /// Send a `startDebugging` reverse request (child session) when a non-child `launch` arrives.
    pub(super) start_debugging: bool,
    /// The child's `startDebugging` arguments instead of a js-debug style `launch`.
    pub(super) child_request: Option<Value>,
    pub(super) ignore_configuration_done: bool,
    pub(super) source_path: Option<String>,
    pub(super) library_frame: Option<Value>,
    pub(super) library_callers: Vec<Value>,
    /// Take this long to answer `source`.
    pub(super) source_delay: Duration,
    /// Fail each `stackTrace` request whose frames include this one (java-debug, one frame's source lookup throwing).
    pub(super) failing_frame: Option<u64>,
    /// Report this process id in the adapter's `process` event (the program being debugged).
    pub(super) debuggee_pid: Option<u32>,
    /// java-debug's spelling of the same event.
    pub(super) java_process_id: bool,
    /// Send one more output event right after the `terminated` event (a program still logging
    /// while it shuts down).
    pub(super) output_after_terminate: bool,
    /// Send `terminated` when the program whose pid was reported is gone, without `exited`
    /// (java-debug after the IDE signals the JVM). Unix only: the script polls the pid with `kill`.
    #[cfg_attr(not(unix), allow(dead_code))]
    pub(super) terminated_when_debuggee_exits: bool,
    /// Advertise `supportsTerminateRequest` (java-debug does not, so Stop signals the program).
    pub(super) supports_terminate: bool,
    /// Answer `setBreakpoints` with unverified breakpoints and no reason (LLDB before the code loads).
    pub(super) unbound_breakpoints: bool,
    /// Answer `setBreakpoints` only once this many are waiting (a client that waits for each never gets one).
    pub(super) hold_set_breakpoints: usize,
    /// Send a `continued` event right after the first `stopped` one.
    pub(super) continued_after_stop: bool,
    /// Close the connection when a `pause` request arrives (the adapter dies).
    pub(super) hang_up_on_pause: bool,
    /// Close the connection at the first request after the first `stopped` event.
    pub(super) hang_up_after_stop: bool,
    /// Answer `continue` with this body and keep the program running, instead of letting it exit.
    pub(super) continue_reply: Option<Value>,
    /// Answer `continue` and stop at a breakpoint again, instead of letting the program exit.
    pub(super) stop_after_continue: bool,
    /// Answer `stepOut` and stop these threads one after the other, 100 ms apart (java-debug
    /// stops the stepping thread right after the call returns).
    pub(super) step_out_stops: &'static [i64],
    /// Refuse `stepOut`.
    pub(super) refuse_step_out: bool,
    /// Refuse `continue`.
    pub(super) refuse_continue: bool,
    /// Stop thread 1 alone at a breakpoint right after each of the first this many `continue`s
    /// that `continue_reply` answers.
    pub(super) breakpoints_after_continue: usize,
    /// The `reason` of the stop a `next` ends with (`step` when unset; kotlin-lsp says `breakpoint`).
    pub(super) step_reason: Option<&'static str>,
    /// Send `stopped` before answering `next` / `stepIn` / `stepOut` / `continue` (like php-debug
    /// when Xdebug finishes a step before the DAP reply is handled).
    pub(super) stop_before_reply: bool,
    /// Send `continued` before answering `next` / `continue`.
    pub(super) continued_before_reply: bool,
    /// Refuse `next`, then stop at a breakpoint (one the program hit meanwhile).
    pub(super) refuse_next: bool,
    /// Send `invalidated { areas: ["variables"] }` right after the first `stopped` event.
    pub(super) invalidated_after_stop: bool,
    /// On `threads`: stop again on thread 2 first, then answer with thread 1 of the earlier stop.
    pub(super) stop_during_threads: bool,
    /// Method breakpoints and field watchpoints are set only once the program runs, as java-debug
    /// does when their class loads.
    pub(super) late_special_breakpoints: bool,
    /// Name of the first stack frame (`main` when unset).
    pub(super) frame_name: Option<&'static str>,
    /// Answer `initialize` only after this long (a slow adapter keeps the session connecting).
    pub(super) delay_initialize: Option<Duration>,
    pub(super) initialized_delay: Duration,
    pub(super) launch_delay: Duration,
    /// Answer `configurationDone` this late, as CodeLLDB does while it loads the program's modules.
    pub(super) configuration_done_delay: Duration,
    /// Answer a child session's `launch` this long after its `configurationDone`, reading
    /// requests meanwhile. Like js-debug, one of `accept` that arrives in between is answered
    /// and has no effect: the log gets a `dropped` entry for it.
    pub(super) child_launch_delay: Duration,
    /// Leave startup pending before `initialized` (false) or after configuration (true).
    pub(super) pending_startup: Option<bool>,
    pub(super) startup_error: Option<&'static str>,
    pub(super) close_during_startup: bool,
    /// GDB 15 semantics: `initialized` right after `initialize`, the program starts at
    /// `launch`, and a `configurationDone` sent while it runs is refused with `notStopped`.
    pub(super) gdb15_starts_at_launch: bool,
    pub(super) launch_after_configuration: bool,
    pub(super) empty_thread_responses: usize,
    /// Requests of the adapter's own (js-debug's `setCustomBreakpoints`…) answered with an empty body.
    pub(super) accept: &'static [&'static str],
    /// Requests of the adapter's own answered with a body and followed by events.
    pub(super) custom: Option<fn(&Value) -> Option<CustomReply>>,
    /// Advertise `supportsReadMemoryRequest`: memory below 0x1010 reads as its low address byte,
    /// memory from there on is unmapped.
    pub(super) read_memory: bool,
    /// Advertise `supportsDisassembleRequest` and `supportsSteppingGranularity`, disassembling like
    /// this adapter: 4-byte instructions from 0x1000 to 0x1100, nothing mapped around them.
    pub(super) disassemble: Option<FakeDisassembler>,
    /// Advertise neither method breakpoints nor field watchpoints (java-analyzer, js-debug).
    pub(super) no_special_breakpoints: bool,
    /// Advertise `supportsExceptionOptions` (java-analyzer).
    pub(super) exception_options: bool,
    /// Advertise `supportsExtendedExceptionOptions` (java-analyzer).
    pub(super) extended_exception_options: bool,
    /// Refuse `setExceptionBreakpoints`.
    pub(super) refuse_exception_breakpoints: bool,
}

#[derive(Clone, Copy, PartialEq)]
#[cfg_attr(not(test), allow(dead_code))]
pub(super) enum FakeDisassembler {
    /// Negative instruction offsets work; unmapped places are `invalid` padding.
    Lldb,
    /// GDB 17: disassembles `instructionOffset + instructionCount` instructions from the reference and
    /// drops the first `instructionOffset` of them, the way a Python slice does.
    Gdb,
}

/// The answer to a request of the adapter's own: the response body, then events (name, body).
pub(super) type CustomReply = (Value, Vec<(&'static str, Value)>);

impl Default for Script {
    fn default() -> Self {
        Self {
            run_in_terminal: None,
            run_in_terminal_env: json!({}),
            end_after_launch: None,
            java_assignment_values: false,
            java_resume_during_request: None,
            unbound_breakpoints: false,
            start_debugging: false,
            child_request: None,
            ignore_configuration_done: false,
            source_path: None,
            library_frame: None,
            library_callers: Vec::new(),
            source_delay: Duration::ZERO,
            failing_frame: None,
            debuggee_pid: None,
            java_process_id: false,
            output_after_terminate: false,
            terminated_when_debuggee_exits: false,
            supports_terminate: true,
            hold_set_breakpoints: 0,
            continued_after_stop: false,
            hang_up_on_pause: false,
            hang_up_after_stop: false,
            continue_reply: None,
            stop_after_continue: false,
            step_out_stops: &[],
            refuse_step_out: false,
            refuse_continue: false,
            breakpoints_after_continue: 0,
            step_reason: None,
            stop_before_reply: false,
            continued_before_reply: false,
            refuse_next: false,
            invalidated_after_stop: false,
            stop_during_threads: false,
            late_special_breakpoints: false,
            frame_name: None,
            delay_initialize: None,
            initialized_delay: Duration::ZERO,
            launch_delay: Duration::ZERO,
            configuration_done_delay: Duration::ZERO,
            child_launch_delay: Duration::ZERO,
            pending_startup: None,
            startup_error: None,
            close_during_startup: false,
            gdb15_starts_at_launch: false,
            launch_after_configuration: false,
            empty_thread_responses: 0,
            accept: &[],
            custom: None,
            read_memory: false,
            disassemble: None,
            no_special_breakpoints: false,
            exception_options: false,
            extended_exception_options: false,
            refuse_exception_breakpoints: false,
        }
    }
}

pub(super) struct FakeLauncher {
    pub(super) log: Log,
    pub(super) script: Script,
}

impl AdapterLauncher for FakeLauncher {
    fn launch(&self, _spec: AdapterSpec, _reuse: Option<u16>) -> LaunchFuture {
        let (client, server) = tokio::io::duplex(1 << 16);
        let log = self.log.clone();
        let script = self.script.clone();
        let launch_after_configuration = script.launch_after_configuration;
        tokio::spawn(fake_adapter(server, log, script));
        let (r, w) = tokio::io::split(client);
        Box::pin(async move {
            Ok(AdapterIo {
                launch_after_configuration,
                reader: Box::new(r),
                writer: Box::new(w),
                child: None,
                port: None,
                stderr: Arc::default(),
                program_output: None,
                elevated: None,
            })
        })
    }
}

pub(super) async fn fake_adapter<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    stream: S,
    log: Log,
    script: Script,
) {
    let (r, w) = tokio::io::split(stream);
    // Shared with the task that answers a child's `launch` late (`child_launch_delay`).
    let w = Arc::new(tokio::sync::Mutex::new(w));
    let mut r = BufReader::new(r);
    let mut seq = 1000;
    let mut pending_launch: Option<i64> = None;
    let mut child = false;
    // Between `configurationDone` and the answer to `launch`.
    let starting = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut held: Vec<Value> = Vec::new();
    let mut stopped = false;
    let mut running = false;
    let mut thread_requests = 0;
    let mut unity = false;
    let mut breakpoints_left = script.breakpoints_after_continue;
    let mut java_resumed = false;
    macro_rules! send {
        ($v:expr) => {{
            let mut v: Value = $v;
            seq += 1;
            v["seq"] = seq.into();
            framing::write_message(&mut *w.lock().await, &serde_json::to_vec(&v).unwrap()).await.unwrap();
        }};
    }
    macro_rules! ok {
        ($req:expr, $body:expr) => {
            send!(json!({"type": "response", "request_seq": $req["seq"], "command": $req["command"], "success": true, "body": $body}))
        };
    }
    while let Ok(Some(body)) = framing::read_message(&mut r).await {
        let msg: Value = serde_json::from_slice(&body).unwrap();
        log.lock().push(msg.clone());
        if msg["type"] == "response" {
            continue;
        }
        if !java_resumed
            && let Some((request, release)) = &script.java_resume_during_request
            && msg["command"] == *request
        {
            java_resumed = true;
            send!(
                json!({"type": "event", "event": "continued", "body": {"threadId": 1, "allThreadsContinued": false}})
            );
            release.notified().await;
        }
        if script.hang_up_after_stop && stopped {
            break;
        }
        match msg["command"].as_str().unwrap_or_default() {
            "initialize" => {
                unity = msg["arguments"]["adapterID"] == "unity";
                if let Some(delay) = script.delay_initialize {
                    tokio::time::sleep(delay).await;
                }
                ok!(
                    msg,
                    json!({
                        "supportsConfigurationDoneRequest": !unity,
                        "supportsCompletionsRequest": true,
                        "supportsTerminateRequest": script.supports_terminate,
                        "supportsSetVariable": true,
                        "supportsFunctionBreakpoints": !script.no_special_breakpoints,
                        "supportsDataBreakpoints": !script.no_special_breakpoints,
                        "supportsStepInTargetsRequest": true,
                        "supportsRestartFrame": true,
                        "supportsGotoTargetsRequest": !unity,
                        "supportsReadMemoryRequest": script.read_memory,
                        "supportsDisassembleRequest": script.disassemble.is_some(),
                        "supportsSteppingGranularity": script.disassemble.is_some(),
                        "supportsExceptionOptions": script.exception_options,
                        "supportsExtendedExceptionOptions": script.extended_exception_options,
                        "exceptionBreakpointFilters": [
                            {"filter": "raised", "label": "Raised"},
                            {"filter": "uncaught", "label": "Uncaught", "default": true, "description": "Uncaught exceptions"},
                            {"filter": "caught", "label": "Caught"},
                        ],
                    })
                );
                if script.gdb15_starts_at_launch {
                    // GDB 15 announces itself before it sees `launch` (which a client that
                    // defers it sends late).
                    send!(json!({"type": "event", "event": "initialized"}));
                }
                if unity {
                    send!(json!({"type": "event", "event": "initialized"}));
                }
            }
            "launch" | "attach" => {
                if unity {
                    ok!(msg, Value::Null);
                    continue;
                }
                if script.gdb15_starts_at_launch {
                    // GDB 15 starts the program here and answers `launch` right away.
                    running = true;
                    ok!(msg, Value::Null);
                    continue;
                }
                if script.close_during_startup {
                    return;
                }
                if let Some(message) = script.startup_error {
                    send!(
                        json!({"type": "response", "request_seq": msg["seq"], "command": msg["command"], "success": false, "message": message})
                    );
                    continue;
                }
                pending_launch = msg["seq"].as_i64();
                child = msg["arguments"]["isChild"] == true;
                if let Some(args) = &script.run_in_terminal {
                    send!(
                        json!({"type": "request", "command": "runInTerminal", "arguments": {"kind": "integrated", "args": args, "env": script.run_in_terminal_env, "cwd": std::env::temp_dir()}})
                    );
                }
                if let Some((delay, exit_code)) = script.end_after_launch {
                    let w = w.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(delay).await;
                        let mut events = Vec::new();
                        if let Some(code) = exit_code {
                            events.push(
                                json!({"type": "event", "seq": 999_997, "event": "exited", "body": {"exitCode": code}}),
                            );
                        }
                        events.push(json!({"type": "event", "seq": 999_998, "event": "terminated"}));
                        for event in events {
                            let _ = framing::write_message(&mut *w.lock().await, &serde_json::to_vec(&event).unwrap())
                                .await;
                        }
                    });
                }
                if script.start_debugging && msg["arguments"]["isChild"] != true {
                    let arguments = script.child_request.clone().unwrap_or_else(
                        // Like js-debug, the child's configuration repeats the launch's `type`.
                        || json!({"request": "launch", "configuration": {"name": "child", "isChild": true, "type": msg["arguments"]["type"]}}),
                    );
                    send!(json!({"type": "request", "command": "startDebugging", "arguments": arguments}));
                }
                if script.pending_startup != Some(false) {
                    tokio::time::sleep(script.initialized_delay).await;
                    send!(json!({"type": "event", "event": "initialized"}));
                }
            }
            "setBreakpoints" => {
                held.push(msg);
                if held.len() < script.hold_set_breakpoints {
                    continue;
                }
                for msg in std::mem::take(&mut held) {
                    let bps: Vec<Value> = msg["arguments"]["breakpoints"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .enumerate()
                        .map(|(i, b)| json!({"id": i + 1, "verified": !script.unbound_breakpoints, "line": b["line"]}))
                        .collect();
                    ok!(msg, json!({"breakpoints": bps}));
                }
            }
            "setExceptionBreakpoints" if script.refuse_exception_breakpoints => {
                send!(
                    json!({"type": "response", "request_seq": msg["seq"], "command": msg["command"], "success": false, "message": "no"})
                );
            }
            "setExceptionBreakpoints" => ok!(msg, json!({})),
            "setFunctionBreakpoints" | "setDataBreakpoints" if script.late_special_breakpoints => {
                // One id for all: java-debug's answer for overloads, which have the same name.
                let id = if msg["command"] == "setDataBreakpoints" { 201 } else { 101 };
                let sent = msg["arguments"]["breakpoints"].as_array().unwrap();
                let bps: Vec<Value> = sent.iter().map(|_| json!({"id": id, "verified": false})).collect();
                ok!(msg, json!({"breakpoints": bps}));
            }
            "setFunctionBreakpoints" | "setDataBreakpoints" => {
                let bps: Vec<Value> = msg["arguments"]["breakpoints"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|b| json!({"verified": b["name"] != "missing", "message": b["name"]}))
                    .collect();
                ok!(msg, json!({"breakpoints": bps}));
            }
            "dataBreakpointInfo" => ok!(
                msg,
                json!({"dataId": format!("Req#{}", msg["arguments"]["name"].as_str().unwrap()), "description": "field", "accessTypes": ["write", "read"]})
            ),
            "stepInTargets" => ok!(
                msg,
                json!({"targets": [{"id": 1, "label": "parse()", "line": 5, "column": 9, "endColumn": 16}, {"id": 2, "label": "run()"}]})
            ),
            "restartFrame" => {
                ok!(msg, Value::Null);
                send!(json!({"type": "event", "event": "stopped", "body": {"reason": "restart", "threadId": 1}}));
            }
            // Line 99 has no code, line 98 is one the adapter refuses to jump to.
            "gotoTargets" => {
                let line = msg["arguments"]["line"].as_i64().unwrap();
                let targets = if line == 99 { json!([]) } else { json!([{"id": line, "label": "here", "line": line}]) };
                ok!(msg, json!({"targets": targets}));
            }
            "goto" if msg["arguments"]["targetId"] == 98 => send!(
                json!({"type": "response", "request_seq": msg["seq"], "command": "goto", "success": false, "message": "can't jump into the middle of a block"})
            ),
            "goto" => {
                ok!(msg, Value::Null);
                send!(json!({"type": "event", "event": "stopped", "body": {"reason": "goto", "threadId": 1}}));
            }
            "next" if script.refuse_next => {
                send!(
                    json!({"type": "response", "request_seq": msg["seq"], "command": "next", "success": false, "message": "refused"})
                );
                // Lets the client handle the refusal before the stop.
                tokio::time::sleep(Duration::from_millis(50)).await;
                send!(json!({"type": "event", "event": "stopped", "body": {"reason": "breakpoint", "threadId": 1}}));
            }
            "next" if script.stop_before_reply => {
                let reason = script.step_reason.unwrap_or("step");
                send!(json!({"type": "event", "event": "stopped", "body": {"reason": reason, "threadId": 1}}));
                tokio::time::sleep(Duration::from_millis(50)).await;
                ok!(msg, Value::Null);
            }
            "next" if script.continued_before_reply => {
                send!(
                    json!({"type": "event", "event": "continued", "body": {"threadId": 1, "allThreadsContinued": false}})
                );
                tokio::time::sleep(Duration::from_millis(50)).await;
                ok!(msg, Value::Null);
            }
            "next" => {
                ok!(msg, Value::Null);
                let reason = script.step_reason.unwrap_or("step");
                send!(json!({"type": "event", "event": "stopped", "body": {"reason": reason, "threadId": 1}}));
            }
            "setVariable" => {
                ok!(msg, json!({"value": format!("{}!", msg["arguments"]["value"].as_str().unwrap()), "type": "int"}))
            }
            "configurationDone" => {
                if script.gdb15_starts_at_launch && running {
                    // GDB 15 answers `configurationDone` with `notStopped` while the program
                    // it started at `launch` is still running.
                    send!(
                        json!({"type": "response", "request_seq": msg["seq"], "command": "configurationDone", "success": false, "message": "notStopped"})
                    );
                    continue;
                }
                tokio::time::sleep(script.configuration_done_delay).await;
                if !script.ignore_configuration_done {
                    ok!(msg, Value::Null);
                }
                if script.pending_startup == Some(true) {
                    continue;
                }
                tokio::time::sleep(script.launch_delay).await;
                if let Some(l) = pending_launch.take() {
                    let answer = json!({"type": "response", "request_seq": l, "command": "launch", "success": true});
                    if child && !script.child_launch_delay.is_zero() {
                        starting.store(true, Ordering::Release);
                        let (w, starting, delay) = (w.clone(), starting.clone(), script.child_launch_delay);
                        tokio::spawn(async move {
                            tokio::time::sleep(delay).await;
                            let mut answer = answer;
                            answer["seq"] = 999_999.into();
                            let _ = framing::write_message(&mut *w.lock().await, &serde_json::to_vec(&answer).unwrap())
                                .await;
                            starting.store(false, Ordering::Release);
                        });
                    } else {
                        send!(answer);
                    }
                }
                if let Some(pid) = script.debuggee_pid {
                    let event = if script.java_process_id {
                        json!({"type": "event", "event": "processid", "body": {"processId": pid, "shellProcessId": pid}})
                    } else {
                        json!({"type": "event", "event": "process", "body": {"name": "prog", "systemProcessId": pid}})
                    };
                    send!(event);
                    #[cfg(unix)]
                    if script.terminated_when_debuggee_exits {
                        let w = w.clone();
                        tokio::spawn(async move {
                            while unsafe { libc::kill(pid as i32, 0) } == 0 {
                                tokio::time::sleep(Duration::from_millis(10)).await;
                            }
                            let event = json!({"type": "event", "seq": 999_998, "event": "terminated"});
                            let _ = framing::write_message(&mut *w.lock().await, &serde_json::to_vec(&event).unwrap())
                                .await;
                        });
                    }
                }
                send!(json!({"type": "event", "event": "output", "body": {"category": "stdout", "output": "hello\n"}}));
                let two_threads =
                    script.java_resume_during_request.as_ref().is_some_and(|(command, _)| *command == "variables");
                let mut stop = json!({"reason": "breakpoint", "threadId": 1, "allThreadsStopped": !two_threads});
                if script.library_frame.is_some() {
                    stop["hitBreakpointIds"] = json!([1]);
                }
                send!(json!({"type": "event", "event": "stopped", "body": stop}));
                if two_threads {
                    send!(
                        json!({"type": "event", "event": "stopped", "body": {"reason": "breakpoint", "threadId": 2, "allThreadsStopped": false}})
                    );
                }
                stopped = true;
                if script.late_special_breakpoints {
                    for (reason, id) in [("removed", 101), ("changed", 101), ("new", 201)] {
                        send!(
                            json!({"type": "event", "event": "breakpoint", "body": {"reason": reason, "breakpoint": {"id": id, "verified": true, "message": reason}}})
                        );
                    }
                }
                if script.invalidated_after_stop {
                    send!(
                        json!({"type": "event", "event": "invalidated", "body": {"areas": ["variables"], "threadId": 1}})
                    );
                }
                if script.continued_after_stop {
                    send!(json!({"type": "event", "event": "continued", "body": {"threadId": 1}}));
                }
                send!(
                    json!({"type": "event", "event": "breakpoint", "body": {"reason": "changed", "breakpoint": {"id": 1, "verified": false, "message": "moved", "line": 9, "source": {"path": script.source_path}}}})
                );
            }
            "threads" if script.stop_during_threads => {
                send!(
                    json!({"type": "event", "event": "stopped", "body": {"reason": "breakpoint", "threadId": 2, "allThreadsStopped": true}})
                );
                // Lets the client handle the stop before it reads the reply.
                tokio::time::sleep(Duration::from_millis(50)).await;
                ok!(msg, json!({"threads": [{"id": 1, "name": "\"main\"@1"}]}));
            }
            "threads" => {
                thread_requests += 1;
                if thread_requests <= script.empty_thread_responses {
                    ok!(msg, json!({"threads": []}));
                } else {
                    ok!(msg, json!({"threads": [{"id": 1, "name": "MainThread"}]}));
                }
            }
            "source" => {
                tokio::time::sleep(script.source_delay).await;
                ok!(msg, json!({"content": "package demo; public class OrderBook {}"}));
            }
            "stackTrace" if let Some(frame) = &script.library_frame => {
                let mut frames = vec![frame.clone()];
                frames.extend_from_slice(&script.library_callers);
                frames.push(json!({"id": 11, "name": "App.main", "line": 6, "source": {"path": "/p/App.java"}}));
                ok!(msg, json!({"stackFrames": frames}));
            }
            "stackTrace" if let Some(bad) = script.failing_frame => {
                let start = msg["arguments"]["startFrame"].as_u64().unwrap();
                let end = (start + msg["arguments"]["levels"].as_u64().unwrap()).min(3);
                if (start..end).contains(&bad) {
                    send!(
                        json!({"type": "response", "request_seq": msg["seq"], "command": "stackTrace", "success": false, "message": "Illegal char <<> at index 21: C:\\p\\com\\x\\<generated>"})
                    );
                } else {
                    let frames: Vec<Value> = (start..end)
                        .map(|i| json!({"id": 10 + i, "name": format!("f{i}"), "line": 1, "column": 1}))
                        .collect();
                    ok!(msg, json!({"stackFrames": frames, "totalFrames": 3}));
                }
            }
            "stackTrace" => ok!(
                msg,
                json!({"stackFrames": [
                    {"id": 10, "name": script.frame_name.unwrap_or("main"), "line": 5, "column": 3, "source": {"path": script.source_path.as_deref().unwrap_or("/p/a.py")}},
                    {"id": 11, "name": "lib", "line": 1, "column": 1, "source": {"path": "/usr/lib/x.py", "presentationHint": "deemphasize"}},
                ]})
            ),
            "scopes" => {
                ok!(msg, json!({"scopes": [{"name": "Locals", "variablesReference": 100, "expensive": false}]}))
            }
            // 200 holds a lazy value (java-debug's toString(), js-debug's getters): asked for, its
            // reference answers one nameless child with the value and the reference of its fields.
            "variables" => match msg["arguments"]["variablesReference"].as_i64() {
                Some(200) => ok!(
                    msg,
                    json!({"variables": [
                        {"name": "order", "value": "Order@7", "type": "Order", "variablesReference": 201,
                         "evaluateName": "order", "presentationHint": {"lazy": true}},
                        {"name": "n", "value": "2", "type": "int", "variablesReference": 0, "presentationHint": {"lazy": false}},
                    ]})
                ),
                Some(201) => ok!(
                    msg,
                    json!({"variables": [{"name": "", "value": "Order@7 \"Order(1)\"", "variablesReference": 202, "evaluateName": "order"}]})
                ),
                _ => ok!(
                    msg,
                    json!({"variables": [
                        {"name": "x", "value": "1", "type": "int", "variablesReference": 0},
                        {"name": "req", "value": "{Req}", "type": "Req", "variablesReference": 101, "evaluateName": "req"},
                    ]})
                ),
            },
            "evaluate" if script.java_assignment_values && msg["arguments"]["expression"] == "args" => {
                ok!(msg, json!({"result": "String[2]", "type": "String[]", "variablesReference": 300}))
            }
            "evaluate" if msg["arguments"]["expression"] == "&msg[0]" => ok!(
                msg,
                json!({"result": "0x1000 \"Hello\"", "type": "char *", "variablesReference": 1, "memoryReference": "0x1000"})
            ),
            "evaluate" => ok!(msg, json!({"result": "42", "type": "int", "variablesReference": 0})),
            "readMemory" => {
                let args = &msg["arguments"];
                let reference = args["memoryReference"].as_str().unwrap().trim_start_matches("0x");
                let start = i64::from_str_radix(reference, 16).unwrap() + args["offset"].as_i64().unwrap_or(0);
                let count = args["count"].as_i64().unwrap();
                const END: i64 = 0x1010;
                if start >= END {
                    send!(
                        json!({"type": "response", "request_seq": msg["seq"], "command": "readMemory", "success": false, "message": format!("Cannot access memory at address {start:#x}")})
                    );
                } else {
                    let bytes: Vec<u8> = (start..(start + count).min(END)).map(|a| a as u8).collect();
                    ok!(
                        msg,
                        json!({"address": format!("{start:#x}"), "data": base64::engine::general_purpose::STANDARD.encode(&bytes), "unreadableBytes": count - bytes.len() as i64})
                    );
                }
            }
            "disassemble" => {
                let args = &msg["arguments"];
                let reference = args["memoryReference"].as_str().unwrap().trim_start_matches("0x");
                let pc = i64::from_str_radix(reference, 16).unwrap() + args["offset"].as_i64().unwrap_or(0);
                let (offset, count) =
                    (args["instructionOffset"].as_i64().unwrap(), args["instructionCount"].as_i64().unwrap());
                let insn = |a: i64| {
                    if (0x1000..0x1100).contains(&a) {
                        json!({"address": format!("{a:#x}"), "instruction": format!("insn {}", (a - 0x1000) / 4), "instructionBytes": "90909090"})
                    } else {
                        json!({"address": format!("{a:#x}"), "instruction": "", "presentationHint": "invalid"})
                    }
                };
                let addresses: Option<Vec<i64>> = match script.disassemble.unwrap() {
                    FakeDisassembler::Lldb => Some((0..count).map(|i| pc + 4 * (offset + i)).collect()),
                    FakeDisassembler::Gdb if offset + count < 0 => None,
                    FakeDisassembler::Gdb => {
                        let all: Vec<i64> = (0..offset + count).map(|i| pc + 4 * i).collect();
                        let from = if offset >= 0 { offset } else { (all.len() as i64 + offset).max(0) };
                        Some(all[from as usize..].to_vec())
                    }
                };
                match addresses {
                    Some(a) => ok!(msg, json!({"instructions": a.into_iter().map(insn).collect::<Vec<_>>()})),
                    None => send!(
                        json!({"type": "response", "request_seq": msg["seq"], "command": "disassemble", "success": false, "message": "Argument 'count' should be an non-negative integer."})
                    ),
                }
            }
            "completions" => ok!(
                msg,
                json!({"targets": [
                    {"label": "getName()", "text": "getName", "type": "method", "detail": "String"},
                    {"label": "name", "type": "field"},
                    {"label": ""},
                ]})
            ),
            "continue" if script.refuse_continue => send!(
                json!({"type": "response", "request_seq": msg["seq"], "command": "continue", "success": false, "message": "Thread is not suspended"})
            ),
            "continue" if script.continue_reply.is_some() => {
                ok!(msg, script.continue_reply.clone().unwrap());
                if breakpoints_left > 0 {
                    breakpoints_left -= 1;
                    send!(
                        json!({"type": "event", "event": "stopped", "body": {"reason": "breakpoint", "threadId": 1}})
                    );
                }
            }
            "stepOut" if script.refuse_step_out => send!(
                json!({"type": "response", "request_seq": msg["seq"], "command": "stepOut", "success": false, "message": "Thread is not suspended"})
            ),
            "continue" if script.stop_before_reply => {
                send!(
                    json!({"type": "event", "event": "stopped", "body": {"reason": "breakpoint", "threadId": 1, "allThreadsStopped": true}})
                );
                tokio::time::sleep(Duration::from_millis(50)).await;
                ok!(msg, json!({"allThreadsContinued": true}));
            }
            "continue" if script.continued_before_reply => {
                send!(
                    json!({"type": "event", "event": "continued", "body": {"threadId": 1, "allThreadsContinued": true}})
                );
                tokio::time::sleep(Duration::from_millis(50)).await;
                ok!(msg, json!({"allThreadsContinued": true}));
            }
            "continue" if script.stop_after_continue => {
                ok!(msg, json!({"allThreadsContinued": true}));
                send!(
                    json!({"type": "event", "event": "stopped", "body": {"reason": "breakpoint", "threadId": 1, "allThreadsStopped": true}})
                );
            }
            "continue" => {
                ok!(msg, json!({"allThreadsContinued": true}));
                send!(json!({"type": "event", "event": "exited", "body": {"exitCode": 3}}));
                send!(json!({"type": "event", "event": "terminated"}));
            }
            "pause" if script.hang_up_on_pause => break,
            "stepOut" if !script.step_out_stops.is_empty() => {
                ok!(msg, Value::Null);
                for (i, thread) in script.step_out_stops.iter().enumerate() {
                    if i > 0 {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    let reason = if i + 1 == script.step_out_stops.len() { "step" } else { "breakpoint" };
                    send!(json!({"type": "event", "event": "stopped", "body": {"reason": reason, "threadId": thread}}));
                }
            }
            "stepIn" | "stepOut" if script.stop_before_reply => {
                send!(json!({"type": "event", "event": "stopped", "body": {"reason": "step", "threadId": 1}}));
                tokio::time::sleep(Duration::from_millis(50)).await;
                ok!(msg, Value::Null);
            }
            "stepIn" | "stepOut" | "pause" => ok!(msg, Value::Null),
            "hotReload" => {
                ok!(msg, Value::Null);
                send!(json!({"type": "event", "event": "flutter.appStarted", "body": {}}));
            }
            "redefineClasses" => {
                send!(
                    json!({"type": "event", "event": "hotcodereplace", "body": {"changeType": "STARTING", "message": "Start hot code replacement procedure..."}})
                );
                ok!(msg, json!({"changedClasses": ["com.x.App"]}));
                send!(
                    json!({"type": "event", "event": "hotcodereplace", "body": {"changeType": 3, "message": "Build completed"}})
                );
            }
            "hotRestart" => {
                ok!(msg, Value::Null);
                let uris = json!({"vmServiceUri": "ws://127.0.0.1:1/t=/ws"});
                let navigate =
                    |file: &str| json!({"kind": "navigate", "data": {"fileUri": file, "line": 3, "column": 5}});
                // Not Flutter's yet: a plain Dart session sends these too.
                send!(json!({"type": "event", "event": "dart.debuggerUris", "body": uris}));
                send!(json!({"type": "event", "event": "dart.toolEvent", "body": navigate("file:///early.dart")}));
                send!(json!({"type": "event", "event": "flutter.appStart", "body": {"deviceId": "d1"}}));
                send!(json!({"type": "event", "event": "dart.debuggerUris", "body": uris}));
                send!(json!({"type": "event", "event": "dart.toolEvent", "body": {"kind": "other", "data": {}}}));
                send!(json!({"type": "event", "event": "dart.toolEvent", "body": navigate("package:a/a.dart")}));
                send!(json!({"type": "event", "event": "dart.toolEvent", "body": navigate("file:///a%20b/main.dart")}));
            }
            "terminate" => {
                ok!(msg, Value::Null);
                send!(json!({"type": "event", "event": "terminated"}));
                if script.output_after_terminate {
                    send!(
                        json!({"type": "event", "event": "output", "body": {"category": "stdout", "output": "late\n"}})
                    );
                }
            }
            "disconnect" => {
                // Like Delve: the adapter ends the program it launched.
                #[cfg(unix)]
                if msg["arguments"]["terminateDebuggee"] == true
                    && let Some(pid) = script.debuggee_pid
                {
                    // SAFETY: plain syscall on the test's own child process.
                    unsafe { libc::kill(pid as i32, libc::SIGKILL) };
                }
                ok!(msg, Value::Null);
                let _ = w.lock().await.shutdown().await;
                break;
            }
            other if script.accept.contains(&other) => {
                if starting.load(Ordering::Acquire) {
                    log.lock().push(json!({"type": "dropped", "command": other}));
                }
                ok!(msg, json!({}))
            }
            other if script.custom.and_then(|custom| custom(&msg)).is_some() => {
                if starting.load(Ordering::Acquire) {
                    log.lock().push(json!({"type": "dropped", "command": other}));
                }
                let (body, events) = script.custom.and_then(|custom| custom(&msg)).unwrap();
                ok!(msg, body);
                for (event, body) in events {
                    send!(json!({"type": "event", "event": event, "body": body}));
                }
            }
            other => send!(
                json!({"type": "response", "request_seq": msg["seq"], "command": other, "success": false, "message": "unsupported"})
            ),
        }
    }
}

pub(super) struct Harness {
    pub(super) manager: Arc<DebugManager>,
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) log: Log,
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) events: Arc<Mutex<Vec<IdeEvent>>>,
    pub(super) owner: SessionOwner,
}

/// An owner whose events are collected in the returned list.
pub(super) fn recording_owner(key: &str) -> (SessionOwner, Arc<Mutex<Vec<IdeEvent>>>) {
    let events: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
    let sink_events = events.clone();
    let sink: SharedSink = Arc::new(move |e: IdeEvent| sink_events.lock().push(e));
    (SessionOwner::new(key, sink), events)
}

pub(super) fn harness(script: Script) -> Harness {
    let log: Log = Arc::default();
    let (owner, events) = recording_owner("main");
    let manager = DebugManager::with_launcher(
        Arc::new(LanguageRegistry::from_configs(Vec::new())),
        Arc::new(FakeLauncher { log: log.clone(), script }),
    );
    // A local attach must not send requests to the developer's own JVMs.
    manager.set_jvm_finder(Arc::new(|_, _| None));
    Harness { manager, log, events, owner }
}

impl Harness {
    pub(super) async fn start(&self, config: LaunchConfig) -> IdeResult<DebugSessionId> {
        self.manager.start(config, self.owner.clone()).await
    }
}

pub(super) fn config() -> LaunchConfig {
    LaunchConfig {
        name: "app".into(),
        adapter: "debugpy".into(),
        request: "launch".into(),
        program: Some("/p/a.py".into()),
        args: vec!["--flag".into()],
        cwd: Some("/p".into()),
        env: BTreeMap::from([("A".into(), "1".into())]),
        extra_json: Some(r#"{"justMyCode": false, "args": ["--override"]}"#.into()),
        elevated: false,
    }
}

/// Starts local attach sessions without contacting a debugger or a real target.
pub async fn local_attach_sessions(count: usize) -> (Arc<DebugManager>, Vec<DebugSessionId>) {
    let pid = std::process::id();
    let h = harness(Script { debuggee_pid: Some(pid), ..Script::default() });
    let config = LaunchConfig {
        request: "attach".into(),
        extra_json: Some(json!({ "processId": pid }).to_string()),
        ..config()
    };
    let mut sessions = Vec::with_capacity(count);
    for _ in 0..count {
        sessions.push(h.start(config.clone()).await.unwrap());
    }
    (h.manager, sessions)
}
