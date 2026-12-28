//! Protocol flow against an in-memory fake adapter.

mod exception_classes;
mod hot_swap;
mod jvm_inspect;
mod stream_trace;

use super::*;
use crate::adapter::{AdapterIo, LaunchFuture};
use base64::Engine;
use ide_core::IdeEvent;
use ide_core::event::DebugEvent;
use ide_jsonrpc::framing;
#[cfg(unix)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

type Log = Arc<Mutex<Vec<Value>>>;

#[cfg(windows)]
#[test]
#[ignore = "child process for Windows stop tests"]
fn windows_debuggee_process() {
    if std::env::var_os("OPENIDEA_TEST_DEBUGGEE").is_none() {
        return;
    }
    if std::env::var("OPENIDEA_TEST_DEBUGGEE").unwrap() == "wrapper" {
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        let mut child = ide_core::process::prepare(&mut command)
            .args(["--exact", "tests::windows_debuggee_process", "--ignored", "--nocapture"])
            .env("OPENIDEA_TEST_DEBUGGEE", "leaf")
            .spawn()
            .unwrap();
        let _ = child.wait();
        return;
    }
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    println!("LISTENING {}", listener.local_addr().unwrap().port());
    std::thread::sleep(Duration::from_secs(60));
}

#[cfg(windows)]
struct WindowsDebuggee(std::process::Child, Option<ide_core::process::ProcessTree>);

#[cfg(windows)]
impl Drop for WindowsDebuggee {
    fn drop(&mut self) {
        if let Some(tree) = &self.1 {
            tree.terminate();
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[cfg(windows)]
fn windows_debuggee(wrapper: bool) -> WindowsDebuggee {
    let mut command = std::process::Command::new(std::env::current_exe().unwrap());
    ide_core::process::prepare(&mut command)
        .args(["--exact", "tests::windows_debuggee_process", "--ignored", "--nocapture"])
        .env("OPENIDEA_TEST_DEBUGGEE", if wrapper { "wrapper" } else { "leaf" })
        .stdout(std::process::Stdio::piped());
    WindowsDebuggee(command.spawn().unwrap(), None)
}

#[cfg(windows)]
#[tokio::test]
async fn windows_stop_releases_the_debuggees_port_before_returning() {
    use std::io::BufRead;
    use std::sync::atomic::Ordering;

    for (second_stop, wrapper, supports_terminate) in
        [(false, false, false), (true, false, false), (true, true, false), (true, true, true)]
    {
        let mut child = windows_debuggee(wrapper);
        let port: u16 = std::io::BufReader::new(child.0.stdout.take().unwrap())
            .lines()
            .map(Result::unwrap)
            .find_map(|line| line.split("LISTENING ").nth(1).and_then(|p| p.parse().ok()))
            .unwrap();
        let pid = child.0.id();
        child.1 = Some(ide_core::process::ProcessTree::capture(pid));
        // A running program: one suspended at a breakpoint is killed at once (#3658), without the
        // wait for its tree this test is about.
        let h = harness(Script {
            debuggee_pid: Some(pid),
            supports_terminate,
            continued_after_stop: true,
            ..Default::default()
        });
        let id = h.start(config()).await.unwrap();
        let session = h.manager.session(id).unwrap();
        // The pid, then the stop at launch and the `continued` that ends it.
        while session.debuggee_pid.load(Ordering::Acquire) != i64::from(pid)
            || session.suspended.ticket() == 0
            || session.suspended.get()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let stop = tokio::spawn({
            let manager = h.manager.clone();
            async move { manager.stop(id).await }
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while session.stop_tree.lock().is_none() && !stop.is_finished() {
            assert!(std::time::Instant::now() < deadline, "Stop did not capture the program tree");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!stop.is_finished(), "Stop must wait for the live program");
        if wrapper {
            assert!(session.stop_tree.lock().is_some());
            child.0.kill().unwrap();
            child.0.wait().unwrap();
            assert!(std::net::TcpListener::bind(("127.0.0.1", port)).is_err(), "the child still owns its port");
        }
        if second_stop {
            h.manager.stop(id).await.unwrap();
        }
        let limit = if second_stop { 10 } else { 25 };
        tokio::time::timeout(Duration::from_secs(limit), stop).await.unwrap().unwrap().unwrap();
        assert!(child.0.try_wait().unwrap().is_some(), "Stop returned with the program alive");
        let _listener = std::net::TcpListener::bind(("127.0.0.1", port)).expect("Stop returned with its port occupied");
    }
}

#[derive(Clone)]
struct Script {
    /// Send a `runInTerminal` reverse request when `launch` arrives.
    run_in_terminal: Option<Vec<String>>,
    /// The `env` of that request.
    run_in_terminal_env: Value,
    /// This long after `launch`, send `exited` with this code (when set), then `terminated`.
    end_after_launch: Option<(Duration, Option<i32>)>,
    /// Make Evaluate return array references so Java statement assignment can address them.
    java_assignment_values: bool,
    /// Continue thread 1 while the request is in flight and wait for the test to release the reply.
    java_resume_during_request: Option<(&'static str, Arc<tokio::sync::Notify>)>,
    /// Send a `startDebugging` reverse request (child session) when a non-child `launch` arrives.
    start_debugging: bool,
    /// The child's `startDebugging` arguments instead of a js-debug style `launch`.
    child_request: Option<Value>,
    ignore_configuration_done: bool,
    source_path: Option<String>,
    library_frame: Option<Value>,
    /// Fail each `stackTrace` request whose frames include this one (java-debug, one frame's source lookup throwing).
    failing_frame: Option<u64>,
    /// Report this process id in the adapter's `process` event (the program being debugged).
    debuggee_pid: Option<u32>,
    /// java-debug's spelling of the same event.
    java_process_id: bool,
    /// Send one more output event right after the `terminated` event (a program still logging
    /// while it shuts down).
    output_after_terminate: bool,
    /// Send `terminated` when the program whose pid was reported is gone, without `exited`
    /// (java-debug after the IDE signals the JVM). Unix only: the script polls the pid with `kill`.
    #[cfg_attr(not(unix), allow(dead_code))]
    terminated_when_debuggee_exits: bool,
    /// Advertise `supportsTerminateRequest` (java-debug does not, so Stop signals the program).
    supports_terminate: bool,
    /// Answer `setBreakpoints` with unverified breakpoints and no reason (LLDB before the code loads).
    unbound_breakpoints: bool,
    /// Answer `setBreakpoints` only once this many are waiting (a client that waits for each never gets one).
    hold_set_breakpoints: usize,
    /// Send a `continued` event right after the first `stopped` one.
    continued_after_stop: bool,
    /// Close the connection when a `pause` request arrives (the adapter dies).
    hang_up_on_pause: bool,
    /// Close the connection at the first request after the first `stopped` event.
    hang_up_after_stop: bool,
    /// Answer `continue` with this body and keep the program running, instead of letting it exit.
    continue_reply: Option<Value>,
    /// Answer `continue` and stop at a breakpoint again, instead of letting the program exit.
    stop_after_continue: bool,
    /// Answer `stepOut` and stop these threads one after the other, 100 ms apart (java-debug
    /// stops the stepping thread right after the call returns).
    step_out_stops: &'static [i64],
    /// Refuse `stepOut`.
    refuse_step_out: bool,
    /// Refuse `continue`.
    refuse_continue: bool,
    /// Stop thread 1 alone at a breakpoint right after each of the first this many `continue`s
    /// that `continue_reply` answers.
    breakpoints_after_continue: usize,
    /// The `reason` of the stop a `next` ends with (`step` when unset; kotlin-lsp says `breakpoint`).
    step_reason: Option<&'static str>,
    /// Send `stopped` before answering `next` / `stepIn` / `stepOut` / `continue` (like php-debug
    /// when Xdebug finishes a step before the DAP reply is handled).
    stop_before_reply: bool,
    /// Send `continued` before answering `next` / `continue`.
    continued_before_reply: bool,
    /// Refuse `next`, then stop at a breakpoint (one the program hit meanwhile).
    refuse_next: bool,
    /// Send `invalidated { areas: ["variables"] }` right after the first `stopped` event.
    invalidated_after_stop: bool,
    /// On `threads`: stop again on thread 2 first, then answer with thread 1 of the earlier stop.
    stop_during_threads: bool,
    /// Method breakpoints and field watchpoints are set only once the program runs, as java-debug
    /// does when their class loads.
    late_special_breakpoints: bool,
    /// Name of the first stack frame (`main` when unset).
    frame_name: Option<&'static str>,
    /// Answer `initialize` only after this long (a slow adapter keeps the session connecting).
    delay_initialize: Option<Duration>,
    initialized_delay: Duration,
    launch_delay: Duration,
    /// Answer `configurationDone` this late, as CodeLLDB does while it loads the program's modules.
    configuration_done_delay: Duration,
    /// Answer a child session's `launch` this long after its `configurationDone`, reading
    /// requests meanwhile. Like js-debug, one of `accept` that arrives in between is answered
    /// and has no effect: the log gets a `dropped` entry for it.
    child_launch_delay: Duration,
    /// Leave startup pending before `initialized` (false) or after configuration (true).
    pending_startup: Option<bool>,
    startup_error: Option<&'static str>,
    close_during_startup: bool,
    /// GDB 15 semantics: `initialized` right after `initialize`, the program starts at
    /// `launch`, and a `configurationDone` sent while it runs is refused with `notStopped`.
    gdb15_starts_at_launch: bool,
    launch_after_configuration: bool,
    empty_thread_responses: usize,
    /// Requests of the adapter's own (js-debug's `setCustomBreakpoints`…) answered with an empty body.
    accept: &'static [&'static str],
    /// Requests of the adapter's own answered with a body and followed by events.
    custom: Option<fn(&Value) -> Option<CustomReply>>,
    /// Advertise `supportsReadMemoryRequest`: memory below 0x1010 reads as its low address byte,
    /// memory from there on is unmapped.
    read_memory: bool,
    /// Advertise `supportsDisassembleRequest` and `supportsSteppingGranularity`, disassembling like
    /// this adapter: 4-byte instructions from 0x1000 to 0x1100, nothing mapped around them.
    disassemble: Option<FakeDisassembler>,
    /// Advertise neither method breakpoints nor field watchpoints (java-analyzer, js-debug).
    no_special_breakpoints: bool,
    /// Advertise `supportsExceptionOptions` (java-analyzer).
    exception_options: bool,
    /// Refuse `setExceptionBreakpoints`.
    refuse_exception_breakpoints: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum FakeDisassembler {
    /// Negative instruction offsets work; unmapped places are `invalid` padding.
    Lldb,
    /// GDB 17: disassembles `instructionOffset + instructionCount` instructions from the reference and
    /// drops the first `instructionOffset` of them, the way a Python slice does.
    Gdb,
}

/// The answer to a request of the adapter's own: the response body, then events (name, body).
type CustomReply = (Value, Vec<(&'static str, Value)>);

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
            refuse_exception_breakpoints: false,
        }
    }
}

struct FakeLauncher {
    log: Log,
    script: Script,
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

async fn fake_adapter<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(stream: S, log: Log, script: Script) {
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
            "source" => ok!(msg, json!({"content": "package demo; public class OrderBook {}"})),
            "stackTrace" if let Some(frame) = &script.library_frame => {
                ok!(
                    msg,
                    json!({"stackFrames": [frame, {"id": 11, "name": "App.main", "line": 6, "source": {"path": "/p/App.java"}}]})
                );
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

struct Harness {
    manager: Arc<DebugManager>,
    log: Log,
    events: Arc<Mutex<Vec<IdeEvent>>>,
    owner: SessionOwner,
}

/// An owner whose events are collected in the returned list.
fn recording_owner(key: &str) -> (SessionOwner, Arc<Mutex<Vec<IdeEvent>>>) {
    let events: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
    let sink_events = events.clone();
    let sink: SharedSink = Arc::new(move |e: IdeEvent| sink_events.lock().push(e));
    (SessionOwner::new(key, sink), events)
}

fn harness(script: Script) -> Harness {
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

/// Session ids that appear in debug events.
fn event_sessions(events: &Mutex<Vec<IdeEvent>>) -> std::collections::BTreeSet<u32> {
    events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Debug { session, .. } => Some(session.0),
            _ => None,
        })
        .collect()
}

impl Harness {
    async fn start(&self, config: LaunchConfig) -> IdeResult<DebugSessionId> {
        self.manager.start(config, self.owner.clone()).await
    }

    async fn wait_event(&self, pred: impl Fn(&DebugEvent) -> bool) -> DebugEvent {
        for _ in 0..200 {
            let found = self.events.lock().iter().find_map(|e| match e {
                IdeEvent::Debug { event, .. } if pred(event) => Some(event.clone()),
                _ => None,
            });
            if let Some(e) = found {
                return e;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("event not received; got {:?}", self.events.lock());
    }

    fn commands(&self) -> Vec<String> {
        self.log
            .lock()
            .iter()
            .filter(|m| m["type"] == "request")
            .map(|m| m["command"].as_str().unwrap().to_owned())
            .collect()
    }

    fn request(&self, command: &str) -> Value {
        self.log.lock().iter().find(|m| m["command"] == command && m["type"] == "request").cloned().unwrap()
    }
}

fn config() -> LaunchConfig {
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

mod local_debuggee {
    use super::*;

    const PID: u32 = 12345;

    async fn check(manager: &DebugManager, id: DebugSessionId, expected: Option<u32>) {
        for _ in 0..200 {
            if manager.debuggee_pid(id).unwrap() == Some(PID) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(manager.debuggee_pid(id).unwrap(), Some(PID));
        assert_eq!(manager.local_debuggee_pid(id).unwrap(), expected);
        match manager.local_debuggee_state(id) {
            OwnershipState::Live(owner) => assert_eq!(Some(owner.root()), expected),
            OwnershipState::Pending => assert_eq!(expected, None),
            OwnershipState::Ended => panic!("session ended"),
        }
    }

    fn adapter_script() -> Script {
        Script { debuggee_pid: Some(PID), ..Script::default() }
    }

    mod ownership {
        use super::*;

        #[cfg(unix)]
        #[tokio::test]
        async fn a_debuggee_tree_excludes_the_adapter() {
            use ide_workspace::memory::{ProcEntry, ProcessTable};

            let h = harness(Script::default());
            let id = h.start(config()).await.unwrap();
            assert_eq!(h.manager.local_debuggee_state(id), OwnershipState::Pending);
            h.manager.session(id).unwrap().record_process(&json!({"systemProcessId": 11, "isLocalProcess": true}));
            let OwnershipState::Live(owner) = h.manager.local_debuggee_state(id) else { panic!("no debuggee") };
            let table = ProcessTable::from_entries([
                ProcEntry { pid: 10, ppid: 1, name: "adapter".into() },
                ProcEntry { pid: 11, ppid: 10, name: "program".into() },
                ProcEntry { pid: 12, ppid: 11, name: "child".into() },
            ]);
            assert_eq!(table.owned_tree(&owner), [11, 12]);
        }

        #[tokio::test]
        async fn a_remote_debuggee_has_no_ownership() {
            let h = harness(adapter_script());
            let extra_json = Some(json!({"debugServer": "10.0.0.5:4711"}).to_string());
            let id = h.start(LaunchConfig { extra_json, ..config() }).await.unwrap();
            check(&h.manager, id, None).await;
            assert_eq!(h.manager.local_debuggee_state(id), OwnershipState::Pending);
        }

        #[cfg(windows)]
        #[tokio::test]
        async fn a_busy_job_is_pending_for_one_read() {
            let h = harness(Script::default());
            let id = h.start(config()).await.unwrap();
            let session = h.manager.session(id).unwrap();
            let child = windows_debuggee(false);
            let pid = child.0.id();
            session.record_debuggee_pid(Some(i64::from(pid)), true);
            *session.job.lock() = Some(ide_core::process::Job::for_child(&child.0).unwrap());
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::scope(|scope| {
                let _job = session.job.lock();
                scope.spawn(|| {
                    let _ = tx.send(h.manager.local_debuggee_state(id));
                });
                let result = rx.recv_timeout(Duration::from_millis(500)).expect("ownership waited for the job");
                assert_eq!(result, OwnershipState::Pending);
            });
            assert!(matches!(
                h.manager.local_debuggee_state(id),
                OwnershipState::Live(Ownership::JobSubtree { root, members, .. }) if root == pid && members.contains(&pid)
            ));
        }

        #[cfg(windows)]
        #[tokio::test]
        async fn an_elevated_session_owns_its_debuggee_alone() {
            let h = harness(adapter_script());
            let id = h.start(config()).await.unwrap();
            check(&h.manager, id, Some(PID)).await;
            assert!(h.manager.session(id).unwrap().job.lock().is_none());
            assert_eq!(h.manager.local_debuggee_state(id), OwnershipState::Live(Ownership::Root { root: PID }));
        }
    }

    #[tokio::test]
    async fn a_launched_local_debuggee_is_local() {
        for java_process_id in [false, true] {
            let h = harness(Script { java_process_id, ..adapter_script() });
            let id = h.start(config()).await.unwrap();
            check(&h.manager, id, Some(PID)).await;
        }
    }

    #[tokio::test]
    async fn is_local_process_false_is_not_local() {
        let h = harness(adapter_script());
        let id = h.start(config()).await.unwrap();
        check(&h.manager, id, Some(PID)).await;
        let session = h.manager.session(id).unwrap();
        for value in [json!(false), json!("true"), Value::Null] {
            session.record_process(&json!({"systemProcessId": PID, "isLocalProcess": true}));
            assert_eq!(h.manager.local_debuggee_pid(id).unwrap(), Some(PID));
            session.record_process(&json!({"systemProcessId": PID, "isLocalProcess": value}));
            assert_eq!(h.manager.local_debuggee_pid(id).unwrap(), None);
            assert_eq!(h.manager.debuggee_pid(id).unwrap(), Some(PID));
        }
        session.record_process(&json!({"processId": PID, "isLocalProcess": true}));
        session.record_process(&json!({"isLocalProcess": false}));
        assert_eq!(h.manager.local_debuggee_pid(id).unwrap(), None);
        assert_eq!(h.manager.debuggee_pid(id).unwrap(), Some(PID));
    }

    #[tokio::test]
    async fn a_debug_server_on_another_host_is_not_local() {
        for (server, expected) in [
            (json!("10.0.0.5:4711"), None),
            (json!("127.0.0.1:4711"), Some(PID)),
            (json!("[::1]:4711"), Some(PID)),
            (json!("localhost:4711"), Some(PID)),
            (json!(4711), Some(PID)),
        ] {
            let h = harness(adapter_script());
            let extra_json = Some(json!({"debugServer": server}).to_string());
            let id = h.start(LaunchConfig { extra_json, ..config() }).await.unwrap();
            check(&h.manager, id, expected).await;
        }
    }

    #[tokio::test]
    async fn an_attach_counts_only_the_requested_pid() {
        for (requested, expected) in [(json!(PID), Some(PID)), (json!("12345:9229"), Some(PID)), (json!(42), None)] {
            let h = harness(adapter_script());
            let extra_json = Some(json!({"processId": requested}).to_string());
            let id = h.start(LaunchConfig { request: "attach".into(), extra_json, ..config() }).await.unwrap();
            check(&h.manager, id, expected).await;
        }
    }

    #[tokio::test]
    async fn an_attach_by_address_is_not_local() {
        let h = harness(adapter_script());
        let extra_json = Some(json!({"host": "localhost", "port": 4711}).to_string());
        let id = h.start(LaunchConfig { request: "attach".into(), extra_json, ..config() }).await.unwrap();
        check(&h.manager, id, None).await;
    }

    #[test]
    fn loopback_hosts_include_both_ip_families() {
        let (parsed, _) = adapter::parse_address("[::1]:4711").unwrap();
        assert_eq!(parsed, "::1");
        for host in ["localhost", "Localhost", " localhost ", "127.0.0.2", "[::1]", parsed.as_str()] {
            assert!(is_loopback_host(host), "{host}");
        }
        for host in ["10.0.0.1", "::", "[::]", "localhost.example", "[localhost]", "[::1"] {
            assert!(!is_loopback_host(host), "{host}");
        }
    }

    #[test]
    fn embedded_adapters_require_a_loopback_connection_or_a_local_child() {
        let registry = godot_registry(6006, "godot", &[]);
        let mut spec = adapter::resolve(&adapter::find_config(&registry, "godot").unwrap(), PathBuf::new());
        assert!(local_adapter(&spec, None, false));
        spec.connect = Some("10.0.0.5:6006".into());
        assert!(!local_adapter(&spec, None, false));
        assert!(local_adapter(&spec, None, true));
        spec.connect = Some("bad address".into());
        assert!(!local_adapter(&spec, None, false));
    }

    #[tokio::test]
    async fn an_unknown_start_over_transport_is_not_local() {
        let h = harness(adapter_script());
        let spec = adapter::resolve(&adapter::find_config(&h.manager.languages, "debugpy").unwrap(), PathBuf::new());
        let io = h.manager.launcher.launch(spec, None).await.unwrap();
        let id = h
            .manager
            .start_over(io, "kernel".into(), "debugpy".into(), json!({"processId": PID}), h.owner, None)
            .await
            .unwrap();
        check(&h.manager, id, None).await;
    }

    async fn start_child(h: &Harness, parent: DebugSessionId, request: &str, args: Value) -> DebugSessionId {
        let session = h.manager.session(parent).unwrap();
        h.manager.start_child(&session, request.into(), args).await.unwrap();
        child_of(h, parent).await
    }

    #[tokio::test]
    async fn a_subprocess_attach_inherits_the_local_launch() {
        let h = harness(adapter_script());
        let root = h.start(config()).await.unwrap();
        let args = json!({"subProcessId": PID, "connect": {"host":"127.0.0.1","port":4711}});
        let child = start_child(&h, root, "attach", args).await;
        check(&h.manager, child, Some(PID)).await;
        let grandchild = start_child(&h, child, "attach", json!({})).await;
        check(&h.manager, grandchild, Some(PID)).await;
    }

    #[tokio::test]
    async fn a_child_with_a_process_id_must_match_it() {
        for (requested, expected) in [(json!(PID), Some(PID)), (json!(42), None), (json!("invalid"), None)] {
            let h = harness(adapter_script());
            let parent = h.start(config()).await.unwrap();
            let child = start_child(&h, parent, "launch", json!({"processId": requested})).await;
            check(&h.manager, child, expected).await;
        }
    }

    #[tokio::test]
    async fn an_attach_root_excludes_its_children() {
        for (request, args) in [("launch", json!({})), ("attach", json!({"processId": PID}))] {
            let h = harness(adapter_script());
            let extra_json = Some(json!({"processId": PID}).to_string());
            let parent = h.start(LaunchConfig { request: "attach".into(), extra_json, ..config() }).await.unwrap();
            check(&h.manager, parent, Some(PID)).await;
            let child = start_child(&h, parent, request, args).await;
            check(&h.manager, child, None).await;
        }
    }

    #[tokio::test]
    async fn a_subprocess_attach_under_a_remote_launch_is_not_local() {
        let h = harness(adapter_script());
        let extra_json = Some(json!({"debugServer": "10.0.0.5:4711"}).to_string());
        let parent = h.start(LaunchConfig { extra_json, ..config() }).await.unwrap();
        let child = start_child(&h, parent, "attach", json!({"subProcessId": PID})).await;
        check(&h.manager, child, None).await;
    }

    async fn local_child(h: &Harness, parent: DebugSessionId) -> DebugSessionId {
        let child = start_child(h, parent, "launch", json!({"isChild":true})).await;
        h.manager.session(child).unwrap().record_process(&json!({"systemProcessId": PID, "isLocalProcess": true}));
        child
    }

    #[tokio::test]
    async fn a_silent_parent_allows_a_locally_confirmed_child() {
        let h = harness(Script::default());
        let parent = h.start(config()).await.unwrap();
        let child = local_child(&h, parent).await;
        check(&h.manager, child, Some(PID)).await;
    }

    #[tokio::test]
    async fn a_remote_process_excludes_new_and_live_descendants() {
        for locality in [json!(false), json!("malformed"), Value::Null] {
            let h = harness(Script::default());
            let parent = h.start(config()).await.unwrap();
            let child = local_child(&h, parent).await;
            let grandchild = local_child(&h, child).await;
            check(&h.manager, grandchild, Some(PID)).await;
            h.manager
                .session(parent)
                .unwrap()
                .record_process(&json!({"systemProcessId": 42, "isLocalProcess": locality}));
            check(&h.manager, child, None).await;
            check(&h.manager, grandchild, None).await;
            let descendant = local_child(&h, grandchild).await;
            check(&h.manager, descendant, None).await;
        }
    }

    #[tokio::test]
    async fn a_remote_parent_excludes_a_child_even_on_loopback() {
        let h = harness(adapter_script());
        let extra_json = Some(json!({"debugServer": "10.0.0.5:4711"}).to_string());
        let id = h.start(LaunchConfig { extra_json, ..config() }).await.unwrap();
        let parent = h.manager.session(id).unwrap();
        let args = json!({"processId": PID, "subProcessId": PID, "connect": {"host":"127.0.0.1","port":4711}});
        h.manager.start_child(&parent, "attach".into(), args).await.unwrap();
        check(&h.manager, child_of(&h, id).await, None).await;
    }
}

fn bp(line: u32) -> Breakpoint {
    Breakpoint { line, condition: None, hit_condition: None, log_message: None, suspend_thread: false, enabled: true }
}

#[tokio::test(start_paused = true)]
async fn slow_launch_and_attach_follow_adapter_startup() {
    for request in ["launch", "attach"] {
        for before_initialized in [true, false] {
            let delay = Duration::from_secs(125);
            let h = harness(Script {
                initialized_delay: if before_initialized { delay } else { Duration::ZERO },
                launch_delay: if before_initialized { Duration::ZERO } else { delay },
                ..Script::default()
            });
            let config = LaunchConfig { request: request.into(), ..config() };
            let id = h.start(config).await.expect("a slow adapter can finish starting");
            h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
            assert!(!h.commands().iter().any(|c| c == "terminate" || c == "disconnect"));
            h.manager.stop(id).await.unwrap();
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_slow_configuration_done_is_waited_for() {
    let h = harness(Script { configuration_done_delay: Duration::from_secs(125), ..Script::default() });
    let id = h
        .start(LaunchConfig { adapter: "codelldb".into(), ..config() })
        .await
        .expect("the adapter answers once the program is loaded");
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    h.manager.stop(id).await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn stop_cancels_pending_launch_and_attach() {
    for request in ["launch", "attach"] {
        for configured in [false, true] {
            let h = harness(Script { pending_startup: Some(configured), ..Script::default() });
            let config = LaunchConfig { request: request.into(), ..config() };
            let start = h.start(config);
            tokio::pin!(start);
            let stop = async {
                loop {
                    let command = if configured { "configurationDone" } else { request };
                    if h.commands().iter().any(|c| c == command) {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
                let id = h.manager.sessions(None)[0].id;
                h.manager.stop(id).await.unwrap();
            };
            let (result, ()) = tokio::join!(&mut start, stop);
            assert_eq!(result.unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
            assert!(h.manager.sessions(None).is_empty());
        }
    }
}

/// GDB 15 must receive breakpoints and configurationDone before launch.
#[tokio::test(start_paused = true)]
async fn gdb_15_launch_waits_for_the_configuration() {
    for deferred in [false, true] {
        let h =
            harness(Script { gdb15_starts_at_launch: true, launch_after_configuration: deferred, ..Script::default() });
        let result = h.start(LaunchConfig { adapter: "gdb".into(), ..config() }).await;
        if deferred {
            let id = result.expect("GDB 15 defers its launch past the configuration");
            let commands = h.commands();
            let pos = |c: &str| commands.iter().position(|x| x == c).unwrap();
            assert!(pos("launch") > pos("configurationDone"), "{commands:?}");
            h.manager.stop(id).await.unwrap();
        } else {
            let error = result.unwrap_err();
            assert!(error.message.contains("configurationDone failed: notStopped"), "{}", error.message);
        }
    }
}

#[tokio::test(start_paused = true)]
async fn gdb_attach_keeps_the_normal_configuration_order() {
    let h = harness(Script { launch_after_configuration: true, ..Script::default() });
    let id = h.start(LaunchConfig { adapter: "gdb".into(), request: "attach".into(), ..config() }).await.unwrap();
    let commands = h.commands();
    let pos = |c: &str| commands.iter().position(|x| x == c).unwrap();
    assert!(pos("attach") < pos("configurationDone"), "{commands:?}");
    h.manager.stop(id).await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn gdb_run_environment_overrides_preserve_inheritance() {
    for explicit in [None, Some(r#"{"env":{"ONLY":"explicit"}}"#)] {
        let h = harness(Script::default());
        let id = h
            .start(LaunchConfig { adapter: "gdb".into(), extra_json: explicit.map(str::to_owned), ..config() })
            .await
            .unwrap();
        let session = h.manager.session(id).unwrap();
        {
            let log = h.log.lock();
            let args = &log.iter().find(|m| m["command"] == "launch").unwrap()["arguments"];
            if explicit.is_some() {
                assert_eq!(args["env"], json!({"ONLY": "explicit"}));
                assert!(session.spec.env.is_empty());
            } else {
                assert!(args.get("env").is_none(), "GDB must inherit its process environment");
                assert!(session.spec.env.contains(&("A".into(), "1".into())));
            }
        }
        h.manager.stop(id).await.unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn startup_still_reports_adapter_failure_and_connection_closure() {
    for request in ["launch", "attach"] {
        let h = harness(Script { startup_error: Some("interpreter could not start"), ..Script::default() });
        let error = h.start(LaunchConfig { request: request.into(), ..config() }).await.unwrap_err();
        assert_eq!(error.message, format!("{request} failed: interpreter could not start"));
        assert!(h.manager.sessions(None).is_empty());
        let h = harness(Script { close_during_startup: true, ..Script::default() });
        let error = h.start(LaunchConfig { request: request.into(), ..config() }).await.unwrap_err();
        assert!(error.message.contains("debug adapter `debugpy` exited during startup"), "{error}");
        assert!(h.manager.sessions(None).is_empty());
    }
}

#[tokio::test]
async fn full_protocol_flow() {
    let h = harness(Script::default());
    let path = PathBuf::from("/p/a.py");
    let disabled = Breakpoint { enabled: false, ..bp(2) };
    let cond = Breakpoint { condition: Some("x > 1".into()), ..bp(7) };
    let thread = Breakpoint { suspend_thread: true, ..bp(9) };
    let states =
        h.manager.set_breakpoints(&h.owner.key, path.clone(), vec![bp(4), disabled, cond, thread]).await.unwrap();
    assert!(states.iter().all(|s| !s.verified), "no session yet");

    let id = h.start(config()).await.unwrap();
    assert!(
        matches!(h.events.lock().first(), Some(IdeEvent::Debug { session, event: DebugEvent::Started { parent: None, .. } }) if *session == id),
        "a session is announced first"
    );
    assert_eq!(
        h.commands(),
        ["initialize", "launch", "setBreakpoints", "setExceptionBreakpoints", "configurationDone"],
        "lifecycle order"
    );
    let init = h.request("initialize");
    assert_eq!(init["arguments"]["clientID"], "openidea");
    assert_eq!(init["arguments"]["linesStartAt1"], true);
    assert_eq!(init["arguments"]["columnsStartAt1"], true);
    assert_eq!(init["arguments"]["pathFormat"], "path");
    assert_eq!(init["arguments"]["supportsRunInTerminalRequest"], true);
    let launch = h.request("launch");
    assert_eq!(launch["arguments"]["program"], "/p/a.py");
    assert_eq!(launch["arguments"]["args"], json!(["--override"]), "extra_json wins");
    assert_eq!(launch["arguments"]["justMyCode"], false);
    assert_eq!(launch["arguments"]["env"]["A"], "1");
    assert_eq!(launch["arguments"]["cwd"], "/p");
    let sb = h.request("setBreakpoints");
    assert_eq!(sb["arguments"]["source"]["path"], "/p/a.py");
    // 0-based → 1-based, disabled omitted, condition and thread-only suspension passed through.
    assert_eq!(
        sb["arguments"]["breakpoints"],
        json!([{"line": 5}, {"line": 8, "condition": "x > 1"}, {"line": 10, "suspendPolicy": "thread"}])
    );
    assert_eq!(h.request("setExceptionBreakpoints")["arguments"]["filters"], json!(["uncaught"]), "defaults");

    match h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await {
        DebugEvent::Stopped { thread_id, reason, all_threads_stopped, .. } => {
            assert_eq!((thread_id, reason.as_str(), all_threads_stopped), (1, "breakpoint", true));
        }
        _ => unreachable!(),
    }
    h.wait_event(
        |e| matches!(e, DebugEvent::Output { category, output } if category == "stdout" && output == "hello\n"),
    )
    .await;
    h.wait_event(|e| matches!(e, DebugEvent::Initialized)).await;

    // Breakpoint states: stored after configuration, updated by the `breakpoint` event (id 1 → first bp).
    h.wait_event(|e| matches!(e, DebugEvent::BreakpointsChanged { path } if path.ends_with("a.py"))).await;
    for _ in 0..100 {
        if h.manager.breakpoint_states(&path).first().is_some_and(|s| !s.verified) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let states = h.manager.breakpoint_states(&path);
    assert_eq!(states[0], BreakpointState { line: 8, verified: false, message: Some("moved".into()) });
    assert_eq!(states[1].message.as_deref(), Some("Disabled"));
    assert!(states[2].verified);

    let threads = h.manager.threads(id).await.unwrap();
    assert_eq!((threads[0].id, threads[0].name.as_str()), (1, "MainThread"));
    let frames = h.manager.stack_trace(id, 1).await.unwrap();
    assert_eq!((frames[0].line, frames[0].column), (4, 2), "1-based → 0-based");
    assert_eq!(frames[0].path.as_deref(), Some(Path::new("/p/a.py")));
    assert_eq!(frames[1].presentation_hint.as_deref(), Some("subtle"));
    let scopes = h.manager.scopes(id, 10).await.unwrap();
    assert_eq!(scopes[0].variables_reference, 100);
    let vars = h.manager.variables(id, 100).await.unwrap();
    assert_eq!(vars[0].type_name.as_deref(), Some("int"));
    assert_eq!(vars[1].variables_reference, 101);
    let v = h.manager.evaluate_in(id, Some(10), "x * 42".into(), Some("watch".into())).await.unwrap();
    assert_eq!((v.name.as_str(), v.value.as_str()), ("x * 42", "42"));
    let eval = h.request("evaluate");
    assert_eq!(eval["arguments"]["context"], "watch");
    assert_eq!(eval["arguments"]["frameId"], 10);
    let items = h.manager.completions(id, Some(10), "req.na".into(), 0, 6).await.unwrap();
    assert_eq!(
        items.iter().map(|c| (c.label.as_str(), c.text.as_deref(), c.kind.as_deref())).collect::<Vec<_>>(),
        [("getName()", Some("getName"), Some("method")), ("name", None, Some("field"))]
    );
    let asked = h.request("completions");
    assert_eq!((asked["arguments"]["line"].clone(), asked["arguments"]["column"].clone()), (json!(1), json!(7)));
    assert_eq!(asked["arguments"]["frameId"], 10);

    // Live breakpoint updates reach the session.
    let states = h.manager.set_breakpoints(&h.owner.key, path.clone(), vec![bp(0)]).await.unwrap();
    assert!(states[0].verified);

    h.manager.resume(id, 1).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Continued { thread_id: 1, .. })).await;
    h.wait_event(|e| matches!(e, DebugEvent::Exited { code: 3, .. })).await;
    h.wait_event(|e| matches!(e, DebugEvent::Terminated)).await;
    for _ in 0..100 {
        if h.manager.sessions(None).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(h.manager.sessions(None).is_empty(), "session removed after termination");
    let console = h.manager.console(&h.owner.key, id).expect("the console outlives the session");
    assert_eq!((console.exit_code, console.ended), (Some(3), true));
    assert!(h.commands().contains(&"disconnect".to_owned()));
    let terminated =
        h.events.lock().iter().filter(|e| matches!(e, IdeEvent::Debug { event: DebugEvent::Terminated, .. })).count();
    assert_eq!(terminated, 1, "terminated emitted once");
}

#[tokio::test]
async fn run_to_cursor_uses_temporary_breakpoint() {
    let h = harness(Script::default());
    let path = PathBuf::from("/p/a.py");
    h.manager.set_breakpoints(&h.owner.key, path.clone(), vec![bp(1)]).await.unwrap();
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    h.manager.run_to(id, 1, path.clone(), 9, false).await.unwrap();
    let sets: Vec<Value> = h
        .log
        .lock()
        .iter()
        .filter(|m| m["command"] == "setBreakpoints" && m["type"] == "request")
        .map(|m| m["arguments"]["breakpoints"].clone())
        .collect();
    assert_eq!(sets.last().unwrap(), &json!([{"line": 2}, {"line": 10}]));
    assert!(h.commands().contains(&"continue".to_owned()));
}

#[tokio::test]
async fn stop_terminates_and_disconnects() {
    let h = harness(Script::default());
    let id = h.start(config()).await.unwrap();
    h.manager.stop(id).await.unwrap();
    let cmds = h.commands();
    let t = cmds.iter().position(|c| c == "terminate").unwrap();
    let d = cmds.iter().position(|c| c == "disconnect").unwrap();
    assert!(t < d);
    assert!(h.manager.sessions(None).is_empty());
    h.wait_event(|e| matches!(e, DebugEvent::Terminated)).await;
    assert!(h.manager.threads(id).await.is_err());
}

#[tokio::test]
async fn unity_attach_waits_for_mono_and_disconnects_without_terminating_editor() {
    let h = harness(Script { empty_thread_responses: 2, ..Script::default() });
    h.manager.set_breakpoints(&h.owner.key, PathBuf::from("/p/a.cs"), vec![bp(4)]).await.unwrap();
    let start = h.start(LaunchConfig {
        adapter: "unity".into(),
        request: "attach".into(),
        program: None,
        extra_json: Some(json!({ "name": "Unity Editor (42)", "__exceptionOptions": [] }).to_string()),
        ..config()
    });
    let ready = async {
        h.wait_event(|e| matches!(e, DebugEvent::Initialized)).await;
        let commands = h.commands();
        let before_breakpoints = commands.iter().take_while(|c| *c != "setBreakpoints");
        assert!(before_breakpoints.filter(|c| *c == "threads").count() >= 3);
        assert!(commands.iter().any(|c| c == "setBreakpoints"));
    };
    let (id, ()) = tokio::join!(start, ready);
    let id = id.unwrap();
    assert_eq!(h.request("attach")["arguments"]["name"], "Unity Editor (42)");
    h.manager.stop(id).await.unwrap();
    assert!(!h.commands().iter().any(|c| c == "launch" || c == "terminate"));
    assert_eq!(h.request("disconnect")["arguments"]["terminateDebuggee"], false);
}

#[tokio::test]
async fn concurrent_sessions_are_independent() {
    let h = harness(Script::default());
    let a = h.start(config()).await.unwrap();
    let b = h.start(config()).await.unwrap();
    assert_ne!(a, b);
    assert_eq!(h.manager.sessions(None).len(), 2);
    h.manager.stop(a).await.unwrap();
    assert_eq!(h.manager.sessions(None).iter().map(|s| s.id).collect::<Vec<_>>(), [b]);
    h.manager.stop(b).await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn run_in_terminal_spawns_debuggee() {
    let h = harness(Script {
        run_in_terminal: Some(vec!["sh".into(), "-c".into(), "echo from-debuggee".into()]),
        ..Script::default()
    });
    h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Output { category, output } if category == "stdout" && output.contains("from-debuggee")))
        .await;
    let response =
        h.log.lock().iter().find(|m| m["type"] == "response" && m["command"] == "runInTerminal").cloned().unwrap();
    assert_eq!(response["success"], true);
    assert!(response["body"]["processId"].as_u64().unwrap() > 0);
}

#[cfg(windows)]
#[tokio::test]
async fn run_in_terminal_compacts_the_adapters_final_path_for_cmd() {
    let path = r"C:\debug-bin;".repeat(700);
    let h = harness(Script {
        run_in_terminal: Some(vec!["cmd.exe".into(), "/d".into(), "/c".into(), "set PATH".into()]),
        run_in_terminal_env: json!({"Path": path}),
        ..Script::default()
    });
    h.start(LaunchConfig { adapter: adapter::JAVA_ANALYZER.into(), ..config() }).await.unwrap();
    h.wait_event(|e| {
        matches!(e, DebugEvent::Output { category, output }
        if category == "stdout" && output.contains(r"C:\debug-bin"))
    })
    .await;
}

/// Gives the children this thread starts Auto mode's proxy; other tests keep their environment.
#[cfg(unix)]
fn use_forwarder() {
    thread_local! {
        static FORWARDER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }
    ide_core::process::set_auto_proxy(|| FORWARDER.get().then(|| "http://127.0.0.1:43210".to_owned()));
    FORWARDER.set(true);
}

#[cfg(unix)]
fn set_manual_proxy() {
    use ide_core::proxy_settings::{ProxyMode, ProxySettings, set_proxy};
    set_proxy(ProxySettings { mode: ProxyMode::Manual, host: "manual".into(), port: 3128, ..Default::default() });
}

/// Held by tests that depend on the process-wide proxy settings.
#[cfg(unix)]
static PROXY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A machine whose environment names a proxy never gets the forwarder: nothing to test there.
#[cfg(unix)]
fn environment_names_proxy() -> bool {
    ide_core::proxy_settings::PROXY_ENV.iter().any(|name| std::env::var_os(name).is_some())
}

#[cfg(unix)]
#[tokio::test]
async fn a_launch_proxy_replaces_the_ides_in_run_in_terminal() {
    let _alone = PROXY.lock().await;
    use_forwarder();
    let mine = || BTreeMap::from([("HTTPS_PROXY".to_owned(), "http://mine:1".to_owned())]);
    for (launch_env, env, expected) in [
        (BTreeMap::new(), json!({}), "<http://127.0.0.1:43210|http://127.0.0.1:43210>"),
        (BTreeMap::new(), json!({"HTTPS_PROXY": "http://mine:1"}), "<http://mine:1|>"),
        (BTreeMap::new(), json!({"HTTPS_PROXY": null}), "<|>"),
        // debugpy starts its launcher without the launch's variables; the launcher adds them.
        (mine(), json!({}), "<|>"),
    ] {
        if !environment_names_proxy() {
            run_in_terminal_prints(launch_env, env, expected).await;
        }
    }
    set_manual_proxy();
    for (launch_env, env, expected) in [
        (BTreeMap::new(), json!({}), "<http://manual:3128|http://manual:3128>"),
        (BTreeMap::new(), json!({"HTTPS_PROXY": "http://mine:1"}), "<http://mine:1|>"),
        (BTreeMap::new(), json!({"https_proxy": "http://mine:1"}), "<|http://mine:1>"),
        (mine(), json!({}), "<|>"),
    ] {
        run_in_terminal_prints(launch_env, env, expected).await;
    }
    ide_core::proxy_settings::set_proxy(Default::default());
}

#[cfg(unix)]
async fn run_in_terminal_prints(launch_env: BTreeMap<String, String>, env: Value, expected: &str) {
    let script = "echo \"<$HTTPS_PROXY|$https_proxy>\"";
    let h = harness(Script {
        run_in_terminal: Some(vec!["sh".into(), "-c".into(), script.into()]),
        run_in_terminal_env: env,
        ..Script::default()
    });
    h.start(LaunchConfig { env: launch_env, ..config() }).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Output { output, .. } if output.contains(expected))).await;
}

/// Most adapters start the program with their own environment under the launch request's `env`.
#[cfg(unix)]
#[test]
fn a_launch_proxy_keeps_the_ides_out_of_the_adapter() {
    let _alone = PROXY.blocking_lock();
    use_forwarder();
    let mut spec = adapter::resolve(
        &adapter::find_config(&LanguageRegistry::from_configs(Vec::new()), "debugpy").unwrap(),
        std::env::temp_dir(),
    );
    let proxies = |spec: &AdapterSpec| {
        let mut cmd = std::process::Command::new("env");
        adapter::prepare_adapter(&mut cmd, spec);
        let set = cmd.get_envs().filter(|(_, v)| v.is_some()).map(|(k, _)| k.to_string_lossy().into_owned());
        set.filter(|k| ide_core::proxy_settings::PROXY_ENV.contains(&k.as_str())).collect::<Vec<_>>()
    };
    let auto = spec.clone();
    spec.env = vec![("HTTPS_PROXY".into(), "http://mine:1".into())];
    set_manual_proxy();
    let manual = proxies(&spec);
    ide_core::proxy_settings::set_proxy(Default::default());
    assert_eq!(manual, ["ALL_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "all_proxy", "http_proxy"]);
    if environment_names_proxy() {
        return;
    }
    let mut spec = auto;
    assert_eq!(proxies(&spec), ["HTTPS_PROXY", "HTTP_PROXY", "http_proxy", "https_proxy"]);
    spec.launch_env = session::launch_env_names(&json!({"env": {"PORT": "1"}}));
    assert_eq!(proxies(&spec).len(), 4);
    for env in [json!({"ALL_PROXY": "http://mine:1"}), json!(["A=1", "ALL_PROXY=http://mine:1"])] {
        spec.launch_env = session::launch_env_names(&json!({ "env": env }));
        assert_eq!(proxies(&spec), Vec::<String>::new());
    }
    // Delve gets the program's variables as its own too.
    spec.env = vec![("HTTPS_PROXY".into(), "http://mine:1".into())];
    spec.launch_env = vec!["HTTPS_PROXY".into()];
    assert_eq!(proxies(&spec), ["HTTPS_PROXY"]);
}

#[cfg(unix)]
fn exits(h: &Harness) -> Vec<(i32, Option<i32>)> {
    h.events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Debug { event: DebugEvent::Exited { code, signal }, .. } => Some((*code, *signal)),
            _ => None,
        })
        .collect()
}

/// java-analyzer runs the JVM through `runInTerminal` and sends only `terminated` when it ends:
/// the console reports the program's real exit code, as the Run console does (#11802).
#[cfg(unix)]
#[tokio::test]
async fn run_in_terminal_program_exit_is_reported_without_exited_event() {
    let h = harness(Script {
        run_in_terminal: Some(vec!["sh".into(), "-c".into(), "exit 3".into()]),
        end_after_launch: Some((Duration::from_millis(300), None)),
        ..Script::default()
    });
    h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Terminated)).await;
    assert_eq!(exits(&h), [(3, None)]);
}

/// Stop: java-analyzer's `terminate` ends the JVM with exit code 0 and the adapter sends
/// `terminated`, possibly before the program has been reaped.
#[cfg(unix)]
#[tokio::test]
async fn stop_reports_run_in_terminal_program_exit() {
    let h = harness(Script {
        run_in_terminal: Some(vec!["sh".into(), "-c".into(), "sleep 0.5; exit 0".into()]),
        ..Script::default()
    });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::ProgramInput)).await;
    h.manager.stop(id).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Terminated)).await;
    assert_eq!(exits(&h), [(0, None)]);
}

/// An adapter that reports the exit itself (CodeLLDB) gets no second exit line.
#[cfg(unix)]
#[tokio::test]
async fn run_in_terminal_program_exit_is_not_reported_twice() {
    let h = harness(Script {
        run_in_terminal: Some(vec!["sh".into(), "-c".into(), "exit 0".into()]),
        end_after_launch: Some((Duration::from_millis(300), Some(3))),
        ..Script::default()
    });
    h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Terminated)).await;
    assert_eq!(exits(&h), [(3, None)]);
}

/// The debug console answers a terminal's cursor position query: ConPTY asks one before it runs
/// the program at all (Windows debuggees never started), and programs that lay out a prompt ask too.
#[tokio::test]
async fn run_in_terminal_answers_cursor_position_queries() {
    #[cfg(unix)]
    let program = vec![
        "sh".into(),
        "-c".into(),
        r"stty -echo -icanon min 6; printf '\033[6n'; reply=$(dd bs=6 count=1 2>/dev/null); stty sane; case $reply in *'[1;1R') echo answered;; esac".into(),
    ];
    #[cfg(windows)]
    let program = vec!["cmd".into(), "/c".into(), "echo answered".into()];
    let h = harness(Script { run_in_terminal: Some(program), ..Script::default() });
    h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Output { output, .. } if output.contains("answered"))).await;
    let output: String = h
        .events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Debug { event: DebugEvent::Output { output, .. }, .. } => Some(output.clone()),
            _ => None,
        })
        .collect();
    assert!(!output.contains("\x1b[6n"), "{output:?}");
}

/// java-analyzer starts the JVM through `runInTerminal`, with the classpath it shortened (an
/// `@argfile` or a manifest jar): the console shows that line, not the one the launch planned.
#[tokio::test]
async fn java_analyzer_echo_is_the_command_line_actually_run() {
    #[cfg(unix)]
    let program: Vec<String> = vec!["sh".into(), "-c".into(), "echo started".into()];
    #[cfg(windows)]
    let program: Vec<String> = vec!["cmd".into(), "/c".into(), "echo started".into()];
    let h = harness(Script { run_in_terminal: Some(program.clone()), ..Script::default() });
    h.start(LaunchConfig {
        adapter: crate::adapter::JAVA_ANALYZER.into(),
        extra_json: Some(r#"{"__launchEcho": "java -cp a.jar;b.jar;c.jar Main"}"#.into()),
        ..config()
    })
    .await
    .unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Output { output, .. } if output.contains("started"))).await;
    let console: Vec<String> = h
        .events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Debug { event: DebugEvent::Output { category, output }, .. } if category == "console" => {
                Some(output.clone())
            }
            _ => None,
        })
        .collect();
    let shown = crate::session::command_line_text(&program[0], &program[1..]);
    assert_eq!(console, [format!("{shown}\n")]);
}

#[tokio::test(start_paused = true)]
async fn java_analyzer_echo_survives_failure_before_run_in_terminal() {
    let h = harness(Script { startup_error: Some("could not launch JVM"), ..Script::default() });
    let error = h
        .start(LaunchConfig {
            adapter: crate::adapter::JAVA_ANALYZER.into(),
            extra_json: Some(r#"{"__launchEcho": "java -cp x Main"}"#.into()),
            ..config()
        })
        .await
        .unwrap_err();
    assert!(error.message.contains("could not launch JVM"), "{error}");
    assert!(h.events.lock().iter().any(|e| matches!(
        e,
        IdeEvent::Debug { event: DebugEvent::Output { category, output }, .. }
            if category == "console" && output == "java -cp x Main\n"
    )));
}

/// An adapter that starts the program itself (java-debug) prints the planned line at once.
#[tokio::test]
async fn launch_echo_of_other_adapters_is_printed_at_start() {
    let h = harness(Script::default());
    h.start(LaunchConfig { extra_json: Some(r#"{"__launchEcho": "java -cp x Main"}"#.into()), ..config() })
        .await
        .unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Output { category, output } if category == "console" && output == "java -cp x Main\n"))
        .await;
}

#[test]
fn command_line_text_quotes_like_the_frontend() {
    use crate::session::command_line_text;
    let args = |a: &[&str]| a.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    assert_eq!(
        command_line_text("C:\\Program Files\\Java\\bin\\java.exe", &args(&["@C:\\t\\cp.argfile", "Main"])),
        "\"C:\\\\Program Files\\\\Java\\\\bin\\\\java.exe\" @C:\\t\\cp.argfile Main"
    );
    assert_eq!(command_line_text("java", &args(&["", "a \"b\""])), "java \"\" \"a \\\"b\\\"\"");
}

#[test]
fn cursor_position_queries_are_taken_out_of_the_output() {
    use crate::session::{partial_cursor_query, take_cursor_queries};
    assert_eq!(take_cursor_queries(b"a\x1b[6nb\x1b[6n"), (b"ab".to_vec(), 2));
    assert_eq!(take_cursor_queries(b"\x1b[0mtext"), (b"\x1b[0mtext".to_vec(), 0));
    assert_eq!(partial_cursor_query(b"text\x1b["), 2);
    assert_eq!(partial_cursor_query(b"text\x1b[6"), 3);
    assert_eq!(partial_cursor_query(b"text\x1b[0m"), 0);
    assert_eq!(partial_cursor_query(b"text"), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn run_in_terminal_program_reads_typed_input() {
    let h = harness(Script {
        // CodeLLDB's launcher asks to clear the terminal; the console keeps its output.
        run_in_terminal: Some(vec![
            "sh".into(),
            "-c".into(),
            "[ -t 0 ] && echo 'name?' && read name && echo \"hello $name\"".into(),
            "--clear-screen".into(),
        ]),
        ..Script::default()
    });
    let session = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::ProgramInput)).await;
    h.wait_event(|e| matches!(e, DebugEvent::Output { output, .. } if output.contains("name?"))).await;
    h.manager.send_input(session, "Bob\n").unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Output { output, .. } if output.contains("hello Bob"))).await;
    let output: String = h
        .events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Debug { event: DebugEvent::Output { category, output }, .. } if category == "stdout" => {
                Some(output.clone())
            }
            _ => None,
        })
        .collect();
    assert!(!output.contains('\r'), "{output:?}");
    h.manager.stop(session).await.unwrap();
    assert!(h.manager.send_input(session, "x\n").is_err());
}

/// A JVM's lines reach the console as it writes them, not wrapped at a pseudo-terminal's width
/// (#12072); standard error keeps its own stream and typed input is shown.
#[tokio::test]
async fn java_analyzer_program_runs_on_pipes() {
    let long = "x".repeat(600);
    #[cfg(unix)]
    let program: Vec<String> =
        vec!["sh".into(), "-c".into(), format!("echo {long}; echo oops >&2; read name; echo \"hello $name\"")];
    #[cfg(windows)]
    let program: Vec<String> = vec![
        "powershell".into(),
        "-NoProfile".into(),
        "-Command".into(),
        format!(
            "[Console]::Out.WriteLine('{long}'); [Console]::Error.WriteLine('oops'); \
             $name = [Console]::In.ReadLine(); [Console]::Out.WriteLine('hello ' + $name)"
        ),
    ];
    let h = harness(Script { run_in_terminal: Some(program), ..Script::default() });
    let session = h.start(LaunchConfig { adapter: crate::adapter::JAVA_ANALYZER.into(), ..config() }).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::ProgramInput)).await;
    // The program may write a line in several pieces.
    let stdout = || {
        let events = h.events.lock();
        events
            .iter()
            .filter_map(|e| match e {
                IdeEvent::Debug { event: DebugEvent::Output { category, output }, .. } if category == "stdout" => {
                    Some(output.as_str())
                }
                _ => None,
            })
            .collect::<String>()
    };
    // The fake adapter prints to stdout too, at any time.
    let wait_stdout = async |text: &str| {
        for _ in 0..500 {
            if stdout().contains(text) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{text:?} not printed; got {:?}", h.events.lock());
    };
    wait_stdout(&format!("{long}\n")).await;
    h.wait_event(
        |e| matches!(e, DebugEvent::Output { category, output } if category == "stderr" && output == "oops\n"),
    )
    .await;
    h.manager.send_input(session, "Bob\n").unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Output { category, output } if category == "input" && output == "Bob\n"))
        .await;
    wait_stdout("hello Bob\n").await;
    h.manager.stop(session).await.unwrap();
}

#[test]
fn java_stream_encoding_is_the_one_the_jvm_uses() {
    use crate::session::java_stream_encoding;
    let v = |a: &[&str]| a.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    let argv = v(&["java", "-Dstdout.encoding=UTF-8", "-Dstdout.encoding=GBK", "-Dsun.stderr.encoding=Big5", "a.Main"]);
    assert_eq!(java_stream_encoding(&argv, "stdout"), Some("GBK"));
    assert_eq!(java_stream_encoding(&argv, "stderr"), Some("Big5"));
    assert_eq!(java_stream_encoding(&v(&["java", "a.Main"]), "stdout"), None);
}

/// A library that writes standard error in the system's charset, whatever the JVM was told.
#[test]
fn debuggee_output_mixes_utf8_and_the_system_code_page() {
    // `Execute SQL：SELECT 1` in GBK.
    let gbk = b"Execute SQL\xa3\xbaSELECT 1\r\n";
    let (tx, rx) = std::sync::mpsc::sync_channel(16);
    let (out, seen) = std::sync::mpsc::channel();
    let decoding = std::thread::spawn(move || {
        crate::session::decode_piped_output(&rx, ide_run::OutputDecoder::mixed(Some(936)), |text| {
            out.send(text).unwrap();
        });
    });
    let utf8 = "初始化成功\n".as_bytes();
    tx.send(utf8[..4].to_vec()).unwrap();
    tx.send(utf8[4..].to_vec()).unwrap();
    tx.send(gbk[..12].to_vec()).unwrap();
    tx.send(gbk[12..].to_vec()).unwrap();
    // A prompt shows without the end of its line.
    tx.send("请输入：".as_bytes().to_vec()).unwrap();
    let mut text = String::new();
    while !text.ends_with("请输入：") {
        text.push_str(&seen.recv_timeout(std::time::Duration::from_secs(10)).expect("the prompt is shown"));
    }
    assert_eq!(text, "初始化成功\nExecute SQL：SELECT 1\n请输入：");
    tx.send(b"ok".to_vec()).unwrap();
    drop(tx);
    decoding.join().unwrap();
    assert_eq!(seen.iter().collect::<String>(), "ok");
}

#[cfg(unix)]
#[tokio::test]
async fn blocked_program_input_does_not_hold_up_shutdown() {
    let h = harness(Script {
        run_in_terminal: Some(vec!["sh".into(), "-c".into(), "stty raw -echo; printf READY; exec sleep 60".into()]),
        ..Script::default()
    });
    let session = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Output { output, .. } if output.contains("READY"))).await;
    let started = std::time::Instant::now();
    h.manager.send_input(session, &"x".repeat(512 * 1024)).unwrap();
    assert!(started.elapsed() < std::time::Duration::from_millis(250));
    h.manager.stop(session).await.unwrap();
    assert!(h.manager.send_input(session, "later").is_err());
}

fn js_config(launch_type: &str) -> LaunchConfig {
    LaunchConfig {
        adapter: "js-debug".into(),
        program: None,
        args: Vec::new(),
        extra_json: Some(format!(r#"{{"type": "{launch_type}"}}"#)),
        ..config()
    }
}

/// The session the adapter started under `parent`.
async fn child_of(h: &Harness, parent: DebugSessionId) -> DebugSessionId {
    for _ in 0..200 {
        if let Some(child) = h.manager.sessions(Some("main")).into_iter().find(|s| s.parent == Some(parent)) {
            return child.id;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("no child session of {parent:?}");
}

/// debugpy's subprocess (`subProcess: true`): an `attach` whose `connect` is the running adapter's
/// client listener, so the child session connects there instead of starting another adapter.
#[tokio::test]
async fn a_debugpy_subprocess_connects_to_the_running_adapter() {
    /// Each launch's reused port and remote host.
    type Launches = Arc<Mutex<Vec<(Option<u16>, Option<String>)>>>;
    struct CaptureLauncher {
        inner: FakeLauncher,
        launches: Launches,
    }
    impl AdapterLauncher for CaptureLauncher {
        fn launch(&self, spec: AdapterSpec, reuse: Option<u16>) -> LaunchFuture {
            self.launches.lock().push((reuse, spec.server_host.clone()));
            self.inner.launch(spec, reuse)
        }
    }
    let child = |host: &str| {
        json!({"request": "attach", "configuration": {"name": "Subprocess 42", "isChild": true, "subProcessId": 42,
            "connect": {"host": host, "port": 51234}}})
    };
    for (host, server_host) in [("127.0.0.1", None), ("10.0.0.5", Some("10.0.0.5".to_owned()))] {
        let launches: Launches = Arc::default();
        let script = Script { start_debugging: true, child_request: Some(child(host)), ..Script::default() };
        let launcher =
            CaptureLauncher { inner: FakeLauncher { log: Arc::default(), script }, launches: launches.clone() };
        let manager =
            DebugManager::with_launcher(Arc::new(LanguageRegistry::from_configs(Vec::new())), Arc::new(launcher));
        let (owner, _) = recording_owner("main");
        let parent = manager.start(config(), owner).await.unwrap();
        for _ in 0..200 {
            if launches.lock().len() == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(*launches.lock(), [(None, None), (Some(51234), server_host)], "{host}");
        manager.stop(parent).await.unwrap();
    }
}

#[tokio::test]
async fn a_browser_page_session_has_the_page_capability() {
    let h = harness(Script { start_debugging: true, ..Script::default() });
    let browser = h.start(js_config("pwa-chrome")).await.unwrap();
    let page = h.manager.capabilities(child_of(&h, browser).await).unwrap();
    assert!(page.js_page && page.live_evaluate);
    assert!(!h.manager.capabilities(browser).unwrap().js_page, "the launch itself is not a page");

    let node = h.start(js_config("pwa-node")).await.unwrap();
    let process = h.manager.capabilities(child_of(&h, node).await).unwrap();
    assert!(!process.js_page && process.live_evaluate);

    let python = h.start(config()).await.unwrap();
    let script = h.manager.capabilities(child_of(&h, python).await).unwrap();
    assert!(!script.js_page && !script.live_evaluate);
}

#[tokio::test]
async fn custom_breakpoints_are_sent_to_a_page_and_refused_elsewhere() {
    let h = harness(Script { start_debugging: true, accept: &["setCustomBreakpoints"], ..Script::default() });
    let browser = h.start(js_config("pwa-chrome")).await.unwrap();
    let page = child_of(&h, browser).await;
    h.manager.js_set_custom_breakpoints(page, vec!["listener:click".into()], vec!["api/".into()]).await.unwrap();
    assert_eq!(requests(&h, "setCustomBreakpoints"), [json!({"ids": ["listener:click"], "xhr": ["api/"]})]);

    let not_a_page = h.manager.js_set_custom_breakpoints(browser, Vec::new(), Vec::new()).await.unwrap_err();
    assert_eq!(not_a_page.kind, ide_core::error::ErrorKind::Unavailable);

    // A js-debug build without the request.
    let old = harness(Script { start_debugging: true, ..Script::default() });
    let browser = old.start(js_config("pwa-chrome")).await.unwrap();
    let page = child_of(&old, browser).await;
    let refused = old.manager.js_set_custom_breakpoints(page, Vec::new(), Vec::new()).await.unwrap_err();
    assert_eq!(refused.kind, ide_core::error::ErrorKind::Unavailable);
}

/// js-debug answers a request of its own that reaches a page after `configurationDone` and
/// before the page's `launch` is answered, and then does nothing with it.
#[tokio::test]
async fn a_page_gets_its_requests_once_its_session_has_started() {
    let h = harness(Script {
        start_debugging: true,
        accept: &["setCustomBreakpoints"],
        child_launch_delay: Duration::from_millis(150),
        ..Script::default()
    });
    let browser = h.start(js_config("pwa-chrome")).await.unwrap();
    let page = child_of(&h, browser).await;
    // Past the page's `configurationDone`, with its `launch` still unanswered.
    tokio::time::sleep(Duration::from_millis(50)).await;
    h.manager.js_set_custom_breakpoints(page, vec!["listener:click".into()], Vec::new()).await.unwrap();
    assert_eq!(requests(&h, "setCustomBreakpoints"), [json!({"ids": ["listener:click"], "xhr": []})]);
    let dropped = h.log.lock().iter().filter(|m| m["type"] == "dropped").count();
    assert_eq!(dropped, 0, "the request reached the page before it took requests");
}

/// js-debug's network requests: `enableNetworking` is followed by one mirrored browser event.
fn network_adapter(msg: &Value) -> Option<CustomReply> {
    match msg["command"].as_str()? {
        "enableNetworking" => Some((
            json!({}),
            vec![(
                "networkEvent",
                json!({ "event": "requestWillBeSent", "data": {
                    "requestId": "7", "timestamp": 1.5, "type": "Fetch",
                    "request": { "method": "GET", "url": "http://localhost:5173/api/items", "headers": {} }
                } }),
            )],
        )),
        "networkCall" => Some((json!({ "body": "é".repeat(600_000), "base64Encoded": false }), Vec::new())),
        _ => None,
    }
}

#[tokio::test]
async fn a_page_reports_its_requests_and_their_bodies() {
    let h = harness(Script {
        start_debugging: true,
        custom: Some(network_adapter),
        child_launch_delay: Duration::from_millis(100),
        ..Script::default()
    });
    let browser = h.start(js_config("pwa-chrome")).await.unwrap();
    let page = child_of(&h, browser).await;

    // Recording is asked for by the session itself, as soon as js-debug takes the request:
    // once it has answered the page's `launch` (before that, the request is never answered).
    let DebugEvent::JsNetwork { event } = h.wait_event(|e| matches!(e, DebugEvent::JsNetwork { .. })).await else {
        unreachable!()
    };
    assert_eq!(
        requests(&h, "enableNetworking"),
        [json!({ "mirrorEvents": ["requestWillBeSent", "responseReceived", "loadingFinished", "loadingFailed"] })]
    );
    let dropped = h.log.lock().iter().filter(|m| m["type"] == "dropped").count();
    assert_eq!(dropped, 0, "recording was asked for before the page took requests");
    assert_eq!((event.request_id.as_str(), event.timestamp_ms), ("7", 1500));
    assert_eq!(event.url.as_deref(), Some("http://localhost:5173/api/items"));

    let body = h.manager.js_response_body(page, "7".into()).await.unwrap();
    assert_eq!(requests(&h, "networkCall"), [json!({ "method": "getResponseBody", "params": { "requestId": "7" } })]);
    // 1.2 MB of two-byte characters: cut at the limit, on a character.
    assert!(body.truncated && !body.base64_encoded);
    assert_eq!(body.body.len(), 1_048_576);
    assert!(body.body.chars().all(|c| c == 'é'));

    assert_eq!(
        h.manager.js_response_body(browser, "7".into()).await.unwrap_err().kind,
        ide_core::error::ErrorKind::Unavailable
    );

    // A Node.js program is not a page: nothing is asked of it.
    let node = h.start(js_config("pwa-node")).await.unwrap();
    child_of(&h, node).await;
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    assert_eq!(requests(&h, "enableNetworking").len(), 1);
}

#[tokio::test]
async fn a_page_whose_requests_the_adapter_does_not_report_says_so() {
    // A js-debug build without `enableNetworking`.
    let h = harness(Script { start_debugging: true, ..Script::default() });
    let browser = h.start(js_config("pwa-chrome")).await.unwrap();
    child_of(&h, browser).await;
    h.wait_event(|e| matches!(e, DebugEvent::JsNetworkUnavailable)).await;
}

/// Where the fake adapter says its CDP proxy listens (`requestCDPProxy`).
static CDP_PROXY_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

fn proxy_adapter(msg: &Value) -> Option<CustomReply> {
    let port = CDP_PROXY_PORT.load(std::sync::atomic::Ordering::Relaxed);
    (msg["command"] == "requestCDPProxy")
        .then(|| (json!({ "host": "127.0.0.1", "port": port, "path": "/session" }), Vec::new()))
}

#[tokio::test]
async fn response_overrides_reach_the_page_through_the_adapters_proxy() {
    use crate::js_cdp::tests::{next, proxy, rule};
    let (url, mut received, _events) = proxy().await;
    let port: u16 = url.trim_start_matches("ws://127.0.0.1:").trim_end_matches("/session").parse().unwrap();
    CDP_PROXY_PORT.store(port, std::sync::atomic::Ordering::Relaxed);

    let h = harness(Script {
        start_debugging: true,
        custom: Some(proxy_adapter),
        child_launch_delay: Duration::from_millis(150),
        ..Script::default()
    });
    let browser = h.start(js_config("pwa-chrome")).await.unwrap();
    let page = child_of(&h, browser).await;

    // Rules that are there as the page starts wait until its session takes requests.
    tokio::time::sleep(Duration::from_millis(50)).await;
    h.manager.js_set_response_overrides(page, vec![rule("api/items", 200, "[]")]).await.unwrap();
    let dropped = h.log.lock().iter().filter(|m| m["type"] == "dropped").count();
    assert_eq!(dropped, 0, "the proxy was asked for before the page took requests");
    assert_eq!(next(&mut received).await.0, "JsDebug.subscribe");
    assert_eq!(
        next(&mut received).await,
        ("Fetch.enable".into(), json!({ "patterns": [{ "urlPattern": "*api/items*", "requestStage": "Request" }] }))
    );
    // Changed rules go over the connection that is open: the proxy is asked for once.
    h.manager.js_set_response_overrides(page, vec![rule("api/users", 200, "[]")]).await.unwrap();
    assert_eq!(next(&mut received).await.1["patterns"][0]["urlPattern"], "*api/users*");
    assert_eq!(requests(&h, "requestCDPProxy").len(), 1);

    h.manager.js_set_response_overrides(page, Vec::new()).await.unwrap();
    assert_eq!(next(&mut received).await.0, "Fetch.disable");
    // A rule switched back on.
    h.manager.js_set_response_overrides(page, vec![rule("api/items", 200, "[]")]).await.unwrap();
    assert_eq!(next(&mut received).await.0, "Fetch.enable");
    assert_eq!(requests(&h, "requestCDPProxy").len(), 1);

    let not_a_page = h.manager.js_set_response_overrides(browser, vec![rule("api", 200, "")]).await.unwrap_err();
    assert_eq!(not_a_page.kind, ide_core::error::ErrorKind::Unavailable);
}

#[tokio::test]
async fn response_overrides_are_unavailable_without_the_adapters_proxy() {
    use crate::js_cdp::tests::rule;
    let h = harness(Script { start_debugging: true, ..Script::default() });
    let browser = h.start(js_config("pwa-chrome")).await.unwrap();
    let page = child_of(&h, browser).await;
    let refused = h.manager.js_set_response_overrides(page, vec![rule("api", 200, "")]).await.unwrap_err();
    assert_eq!(refused.kind, ide_core::error::ErrorKind::Unavailable);
    // Nothing to switch off is not an error.
    h.manager.js_set_response_overrides(page, Vec::new()).await.unwrap();
}

/// A port nothing listens on, which the fake adapter gives as its CDP proxy.
static DEAD_PROXY_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

fn dead_proxy_adapter(msg: &Value) -> Option<CustomReply> {
    let port = DEAD_PROXY_PORT.load(std::sync::atomic::Ordering::Relaxed);
    (msg["command"] == "requestCDPProxy")
        .then(|| (json!({ "host": "127.0.0.1", "port": port, "path": "/session" }), Vec::new()))
}

#[tokio::test]
async fn response_overrides_that_cannot_reach_the_browser_are_an_error() {
    use crate::js_cdp::tests::rule;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    DEAD_PROXY_PORT.store(listener.local_addr().unwrap().port(), std::sync::atomic::Ordering::Relaxed);
    drop(listener);

    let h = harness(Script { start_debugging: true, custom: Some(dead_proxy_adapter), ..Script::default() });
    let browser = h.start(js_config("pwa-chrome")).await.unwrap();
    let page = child_of(&h, browser).await;
    let unreachable = h.manager.js_set_response_overrides(page, vec![rule("api", 200, "")]).await.unwrap_err();
    assert_eq!(unreachable.kind, ide_core::error::ErrorKind::Unavailable);
    // The next rules try again instead of going to a connection that never was.
    let again = h.manager.js_set_response_overrides(page, vec![rule("api", 200, "")]).await.unwrap_err();
    assert_eq!(again.kind, ide_core::error::ErrorKind::Unavailable);
    assert_eq!(requests(&h, "requestCDPProxy").len(), 2);
}

/// The file the fake adapter says it records a CPU profile into (`profileStarted`).
static PROFILE_FILE: parking_lot::Mutex<String> = parking_lot::Mutex::new(String::new());

fn profiling_adapter(msg: &Value) -> Option<CustomReply> {
    match msg["command"].as_str()? {
        "startProfile" => {
            Some((json!({}), vec![("profileStarted", json!({ "file": *PROFILE_FILE.lock(), "type": "cpu" }))]))
        }
        "stopProfile" => Some((json!({}), vec![("profilerStateUpdate", json!({ "label": "", "running": false }))])),
        _ => None,
    }
}

#[tokio::test]
async fn a_pages_cpu_profile_is_handed_over_as_a_cpuprofile_file() {
    let recorded = std::env::temp_dir().join(format!("openidea-dap-profile-{}", std::process::id()));
    std::fs::write(&recorded, r#"{"nodes":[],"samples":[]}"#).unwrap();
    *PROFILE_FILE.lock() = recorded.to_string_lossy().into_owned();

    let h = harness(Script { start_debugging: true, custom: Some(profiling_adapter), ..Script::default() });
    let browser = h.start(js_config("pwa-chrome")).await.unwrap();
    let page = child_of(&h, browser).await;

    // Nothing is being recorded yet.
    let idle = h.manager.js_stop_profile(page).await.unwrap_err();
    assert_eq!(idle.kind, ide_core::error::ErrorKind::InvalidInput);

    h.manager.js_start_profile(page).await.unwrap();
    assert_eq!(requests(&h, "startProfile"), [json!({ "type": "cpu" })]);
    let dir = h.manager.js_stop_profile(page).await.unwrap();
    assert_eq!(requests(&h, "stopProfile").len(), 1);
    let files: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(files, ["page.cpuprofile"]);
    assert_eq!(std::fs::read_to_string(dir.join("page.cpuprofile")).unwrap(), r#"{"nodes":[],"samples":[]}"#);
    // One recording is handed over once.
    assert_eq!(h.manager.js_stop_profile(page).await.unwrap_err().kind, ide_core::error::ErrorKind::InvalidInput);

    // The adapter's file isn't there when it is asked for (the hand-over above took the first one).
    assert!(!recorded.exists());
    h.manager.js_start_profile(page).await.unwrap();
    assert_eq!(h.manager.js_stop_profile(page).await.unwrap_err().kind, ide_core::error::ErrorKind::Unavailable);

    assert_eq!(h.manager.js_start_profile(browser).await.unwrap_err().kind, ide_core::error::ErrorKind::Unavailable);
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_child_session_is_named_by_the_adapter_unless_it_is_a_blank_page() {
    assert_eq!(child_name(&json!({ "name": "server.js [4120]" }), "Server"), "server.js [4120]");
    assert_eq!(child_name(&json!({ "name": "about:blank" }), "Shop in Chrome"), "Shop in Chrome");
    assert_eq!(child_name(&json!({ "name": "" }), "Shop in Chrome"), "Shop in Chrome");
    assert_eq!(child_name(&json!({}), "Shop in Chrome"), "Shop in Chrome");
}

#[test]
fn launch_arguments_merge_and_defaults() {
    let mut c = config();
    c.extra_json = None;
    c.args.clear();
    c.env.clear();
    let args = launch_arguments(&c).unwrap();
    assert_eq!(
        args,
        json!({"name": "app", "request": "launch", "type": "debugpy", "program": "/p/a.py", "cwd": "/p"}),
        "`request` is in the arguments, as VS Code sends it"
    );
    c.extra_json = Some("[1]".into());
    assert!(launch_arguments(&c).is_err());
    c.extra_json = Some("{bad".into());
    assert!(launch_arguments(&c).is_err());
}

#[test]
fn frame_and_variable_conversion() {
    let f = frame_from(&json!({"id": 1, "name": "f", "line": 1, "column": 1}));
    assert_eq!((f.line, f.column, f.path), (0, 0, None));
    let f = frame_from(&json!({"id": 1, "name": "f", "line": 0, "column": 0, "presentationHint": "label"}));
    assert_eq!((f.line, f.presentation_hint.as_deref()), (0, Some("label")));
    let v = variable_from(&json!({"name": "a", "value": "1", "type": ""}));
    assert_eq!(v.type_name, None);
}

#[tokio::test]
async fn unknown_adapter_is_unavailable() {
    let h = harness(Script::default());
    let mut c = config();
    c.adapter = "no-such-adapter".into();
    let err = h.start(c).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
}

#[test]
fn netcoredbg_exception_filters_take_a_list_of_types() {
    // netcoredbg 3.2.0-1092's `initialize` response.
    let caps = json!({
        "supportsExceptionFilterOptions": true,
        "exceptionBreakpointFilters": [
            { "filter": "user-unhandled", "label": "user-unhandled" },
            { "filter": "all", "label": "all" },
        ],
    });
    let filters = exception_filters_from(&caps, "netcoredbg");
    let shown: Vec<_> = filters.iter().map(|f| (f.label.as_str(), f.supports_condition)).collect();
    assert_eq!(shown, [("User-Unhandled Exceptions", true), ("All Exceptions", true)]);
    // Another adapter's filters stay as it describes them.
    assert_eq!(exception_filters_from(&caps, "debugpy")[1].label, "all");

    let both = || vec!["user-unhandled".to_owned(), "all".to_owned()];
    let conditions = |c: &str| BTreeMap::from([("netcoredbg:all".to_owned(), c.to_owned())]);
    assert_eq!(
        exception_arguments(&filters, both(), &conditions(" System.ArgumentException "), "netcoredbg"),
        json!({
            "filters": ["user-unhandled"],
            "filterOptions": [{ "filterId": "all", "condition": "System.ArgumentException" }],
        })
    );
    // A blank condition is none, and a disabled filter's condition is not sent.
    assert_eq!(
        exception_arguments(&filters, both(), &conditions("   "), "netcoredbg"),
        json!({ "filters": ["user-unhandled", "all"] })
    );
    assert_eq!(
        exception_arguments(&filters, vec![], &conditions("System.ArgumentException"), "netcoredbg"),
        json!({ "filters": [] })
    );
}

#[tokio::test]
async fn exception_filters_and_set_variable() {
    let h = harness(Script::default());
    h.manager.set_exception_breakpoints(BTreeMap::from([("raised".into(), true)]), BTreeMap::new()).await.unwrap();
    let id = h.start(config()).await.unwrap();
    let sets = || -> Vec<Value> {
        h.log
            .lock()
            .iter()
            .filter(|m| m["command"] == "setExceptionBreakpoints" && m["type"] == "request")
            .map(|m| m["arguments"]["filters"].clone())
            .collect()
    };
    assert_eq!(sets(), [json!(["raised", "uncaught"])], "choice + default applied at start");

    let all = h.manager.exception_filters(Some("main"));
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].session, id);
    assert_eq!(all[0].filters[1].label, "Uncaught");
    assert!(all[0].filters[1].default);
    assert_eq!(all[0].filters[1].description.as_deref(), Some("Uncaught exceptions"));

    h.manager
        .set_exception_breakpoints(
            BTreeMap::from([("raised".into(), false), ("uncaught".into(), false)]),
            BTreeMap::new(),
        )
        .await
        .unwrap();
    assert_eq!(sets().last().unwrap(), &json!([]), "live update");
    h.manager
        .set_exception_breakpoints(
            BTreeMap::from([
                ("debugpy:raised".into(), true),
                ("raised".into(), false),
                ("js-debug:uncaught".into(), true),
            ]),
            BTreeMap::new(),
        )
        .await
        .unwrap();
    assert_eq!(
        sets().last().unwrap(),
        &json!(["raised", "uncaught"]),
        "adapter-scoped choice wins; others' don't apply"
    );

    let v = h.manager.set_variable(id, 100, "x".into(), None, Some(10), "5".into()).await.unwrap();
    assert_eq!((v.value.as_str(), v.type_name.as_deref()), ("5!", Some("int")));
    let req = h.request("setVariable");
    assert_eq!(req["arguments"], json!({"variablesReference": 100, "name": "x", "value": "5"}));
    // No setExpression support: a variable without a container cannot be changed.
    assert!(h.manager.set_variable(id, 0, "y".into(), Some("y".into()), None, "1".into()).await.is_err());
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn sessions_deliver_events_to_their_owner_only() {
    let h = harness(Script { start_debugging: true, ..Script::default() });
    let (other, other_events) = recording_owner("other");
    let a = h.start(config()).await.unwrap();
    let b = h.manager.start(config(), other).await.unwrap();

    // Each adapter starts a child session, which inherits its parent's owner.
    let mut child = None;
    for _ in 0..200 {
        child = h.manager.sessions(Some("main")).into_iter().find(|s| s.parent == Some(a));
        if child.is_some() && h.manager.sessions(Some("other")).iter().any(|s| s.parent == Some(b)) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let child = child.expect("child session started").id;
    for _ in 0..200 {
        if event_sessions(&h.events).contains(&child.0) && event_sessions(&other_events).contains(&b.0) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;

    let ids =
        |owner| h.manager.sessions(Some(owner)).into_iter().map(|s| s.id.0).collect::<std::collections::BTreeSet<_>>();
    let (main_ids, other_ids) = (ids("main"), ids("other"));
    assert!(main_ids.contains(&a.0) && main_ids.contains(&child.0) && !main_ids.contains(&b.0));
    assert!(other_ids.contains(&b.0) && main_ids.is_disjoint(&other_ids));
    assert_eq!(other_ids.len(), 2, "b and its child");

    let mine = event_sessions(&h.events);
    let theirs = event_sessions(&other_events);
    assert!(mine.contains(&a.0) && mine.contains(&child.0), "owner gets its sessions and their children: {mine:?}");
    assert!(mine.is_subset(&main_ids), "no events of another owner's sessions: {mine:?}");
    assert!(theirs.contains(&b.0) && theirs.is_subset(&other_ids), "other owner only sees its own: {theirs:?}");
    // A child is announced to its owner with its parent, before any of its other events.
    let first_of_child = h.events.lock().iter().find_map(|e| match e {
        IdeEvent::Debug { session, event } if *session == child => Some(event.clone()),
        _ => None,
    });
    assert!(
        matches!(&first_of_child, Some(DebugEvent::Started { name, parent: Some(p), .. }) if name == "child" && *p == a),
        "{first_of_child:?}"
    );
    let filters: Vec<u32> = h.manager.exception_filters(Some("other")).iter().map(|f| f.session.0).collect();
    assert!(filters.iter().all(|id| other_ids.contains(id)) && filters.contains(&b.0));
    assert_eq!(h.manager.sessions(None).len(), 4);

    h.manager.stop(b).await.unwrap();
    for _ in 0..100 {
        if other_events.lock().iter().any(|e| matches!(e, IdeEvent::Debug { event: DebugEvent::Terminated, .. })) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        !h.events
            .lock()
            .iter()
            .any(|e| matches!(e, IdeEvent::Debug { session, event: DebugEvent::Terminated } if *session == b)),
        "termination of another owner's session is not delivered here"
    );
    assert!(other_events.lock().iter().any(|e| matches!(e, IdeEvent::Debug { event: DebugEvent::Terminated, .. })));
    h.manager.stop(a).await.unwrap();
}

#[test]
fn debug_server_is_taken_from_launch_arguments() {
    let local = |port| Some(DebugServer { host: None, port, preamble: None });
    let remote = |host: &str, port| Some(DebugServer { host: Some(host.into()), port, preamble: None });
    let mut args = json!({"name": "x", "debugServer": 4711, "mainClass": "a.B"});
    assert_eq!(take_debug_server(&mut args).unwrap(), local(4711));
    assert!(args.get("debugServer").is_none());
    assert_eq!(args["mainClass"], "a.B");
    assert_eq!(take_debug_server(&mut json!({"debugServer": "5005"})).unwrap(), local(5005));
    assert_eq!(take_debug_server(&mut json!({"name": "x"})).unwrap(), None);
    // A remote adapter: `dlv --headless --listen=:2345`, `debugpy --listen 0.0.0.0:5678`.
    assert_eq!(take_debug_server(&mut json!({"debugServer": "build-box:2345"})).unwrap(), remote("build-box", 2345));
    assert_eq!(take_debug_server(&mut json!({"debugServer": "10.0.0.7:5678"})).unwrap(), remote("10.0.0.7", 5678));
    assert_eq!(take_debug_server(&mut json!({"debugServer": "[::1]:2345"})).unwrap(), remote("::1", 2345));
    assert_eq!(take_debug_server(&mut json!({"debugServer": ":2345"})).unwrap(), local(2345));
    assert!(take_debug_server(&mut json!({"debugServer": 0})).is_err());
    assert!(take_debug_server(&mut json!({"debugServer": 70000})).is_err());
    assert!(take_debug_server(&mut json!({"debugServer": "host:"})).is_err());
    assert!(take_debug_server(&mut json!({"debugServer": "host:abc"})).is_err());
    // java-debug's session token, which the IDE adds: sent on connecting, never to the adapter.
    let mut args = json!({"debugServer": 4711, crate::DEBUG_SERVER_PREAMBLE: "JavaDebug-Auth: t\r\n\r\n"});
    let server = take_debug_server(&mut args).unwrap().unwrap();
    assert_eq!(server.preamble.as_deref(), Some("JavaDebug-Auth: t\r\n\r\n"));
    assert_eq!(args, json!({}));
}

#[test]
fn free_port_placeholder_is_one_port_everywhere() {
    let mut args = json!({
        "runtimeArgs": ["run", "--inspect-wait=127.0.0.1:${freePort}", "main.ts"],
        "attachSimplePort": "${freePort}",
        "env": {"PORT": "${freePort}"},
        "name": "no placeholder",
    });
    let mut calls = 0;
    substitute_free_port(&mut args, &mut || {
        calls += 1;
        Ok(9339)
    })
    .unwrap();
    assert_eq!(calls, 1, "one port per launch");
    assert_eq!(args["runtimeArgs"], json!(["run", "--inspect-wait=127.0.0.1:9339", "main.ts"]));
    assert_eq!(args["attachSimplePort"], json!(9339), "a bare placeholder becomes a number");
    assert_eq!(args["env"]["PORT"], "9339", "environment values stay strings");
    assert_eq!(args["name"], "no placeholder");
    let mut none = json!({"program": "a.js"});
    substitute_free_port(&mut none, &mut || panic!("no port needed")).unwrap();
}

/// Deno under js-debug: the placeholder gets a real port, and js-debug gets the
/// workspace folder its default `outFiles` (TypeScript breakpoints via source maps) need.
#[tokio::test]
async fn js_debug_launch_gets_port_and_workspace_folder() {
    let h = harness(Script::default());
    let config = LaunchConfig {
        name: "main.ts".into(),
        adapter: "js-debug".into(),
        request: "launch".into(),
        program: None,
        args: vec![],
        cwd: Some("/p".into()),
        env: BTreeMap::new(),
        extra_json: Some(
            json!({
                "runtimeExecutable": "deno",
                "runtimeArgs": ["run", "--inspect-wait=127.0.0.1:${freePort}", "main.ts"],
                "attachSimplePort": "${freePort}",
            })
            .to_string(),
        ),
        elevated: false,
    };
    h.start(config).await.unwrap();
    let launch = h.request("launch")["arguments"].clone();
    let port = launch["attachSimplePort"].as_u64().expect("a number");
    assert!(port > 0);
    assert_eq!(launch["runtimeArgs"][1], format!("--inspect-wait=127.0.0.1:{port}"));
    assert_eq!(launch["__workspaceFolder"], "/p");
    assert_eq!(launch["type"], "pwa-node");
}

/// CodeLLDB treats console input as LLDB commands unless told otherwise: Evaluate Expression
/// and the Debug Console send expressions, so its console evaluates them. A launch
/// configuration that picks a console mode keeps it.
#[tokio::test]
async fn codelldb_console_evaluates_expressions() {
    let launch_with = |extra: Value| async move {
        let h = harness(Script::default());
        let config = LaunchConfig {
            name: "demo".into(),
            adapter: "codelldb".into(),
            request: "launch".into(),
            program: Some("/p/target/debug/demo".into()),
            args: vec![],
            cwd: Some("/p".into()),
            env: BTreeMap::new(),
            extra_json: Some(extra.to_string()),
            elevated: false,
        };
        h.start(config).await.unwrap();
        h.request("launch")["arguments"].clone()
    };
    let launch = launch_with(json!({})).await;
    assert_eq!(launch["_adapterSettings"]["consoleMode"], "evaluate");
    assert_eq!(launch["sourceLanguages"], json!(["cpp"]));

    let launch =
        launch_with(json!({"_adapterSettings": {"consoleMode": "commands", "showDisassembly": "never"}})).await;
    assert_eq!(launch["_adapterSettings"], json!({"consoleMode": "commands", "showDisassembly": "never"}));
    let launch = launch_with(json!({"_adapterSettings": {"showDisassembly": "never"}})).await;
    assert_eq!(launch["_adapterSettings"], json!({"consoleMode": "evaluate", "showDisassembly": "never"}));
}

/// Rust formatters can crash CodeLLDB on C++ values: only a Cargo package's program gets them.
#[test]
fn codelldb_formats_rust_only_for_a_cargo_package() {
    let dir = tempfile::tempdir().unwrap();
    let (package, game) = (dir.path().join("tool"), dir.path().join("game"));
    std::fs::create_dir_all(package.join("target/debug")).unwrap();
    std::fs::create_dir_all(&game).unwrap();
    std::fs::write(package.join("Cargo.toml"), "").unwrap();
    let program = package.join("target/debug/tool");
    assert_eq!(codelldb_language(&game, &json!({"program": program})), "rust");
    assert_eq!(codelldb_language(dir.path(), &json!({"program": "tool/target/debug/tool"})), "rust");
    assert_eq!(codelldb_language(&package, &json!({"program": "/usr/bin/true"})), "rust");
    assert_eq!(codelldb_language(&game, &json!({"program": game.join("game")})), "cpp");
    assert_eq!(codelldb_language(&game, &json!({})), "cpp");
}

/// An adapter that is already listening (java-debug inside jdtls): the client
/// connects over TCP to the `debugServer` port instead of spawning anything.
#[tokio::test]
async fn connects_to_running_debug_server_over_tcp() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let log: Log = Arc::default();
    let server_log = log.clone();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        fake_adapter(stream, server_log, Script::default()).await;
    });
    let (owner, events) = recording_owner("main");
    let manager = DebugManager::new(Arc::new(LanguageRegistry::from_configs(Vec::new())));
    let config = LaunchConfig {
        name: "App".into(),
        adapter: "java-debug".into(),
        request: "launch".into(),
        program: None,
        args: vec![],
        cwd: Some(std::env::temp_dir().into()),
        env: BTreeMap::new(),
        extra_json: Some(json!({"debugServer": port, "mainClass": "demo.App"}).to_string()),
        elevated: false,
    };
    let id = manager.start(config, owner).await.unwrap();
    let launch = log.lock().iter().find(|m| m["command"] == "launch").cloned().unwrap();
    assert_eq!(launch["arguments"]["mainClass"], "demo.App");
    assert_eq!(launch["arguments"]["type"], "java");
    assert!(launch["arguments"].get("debugServer").is_none(), "consumed by the client");
    assert_eq!(manager.threads(id).await.unwrap()[0].name, "MainThread");
    manager.stop(id).await.unwrap();
    assert!(manager.sessions(None).is_empty());
    assert!(events.lock().iter().any(|e| matches!(e, IdeEvent::Debug { event: DebugEvent::Started { .. }, .. })));
}

#[tokio::test]
async fn delve_adapter_inherits_the_selected_go_environment() {
    struct CaptureLauncher {
        inner: FakeLauncher,
        env: Arc<Mutex<Vec<(String, String)>>>,
        launch_env: Arc<Mutex<Vec<String>>>,
    }
    impl AdapterLauncher for CaptureLauncher {
        fn launch(&self, spec: AdapterSpec, reuse: Option<u16>) -> LaunchFuture {
            *self.env.lock() = spec.env.clone();
            *self.launch_env.lock() = spec.launch_env.clone();
            self.inner.launch(spec, reuse)
        }
    }
    let (env, launch_env) = (Arc::new(Mutex::new(Vec::new())), Arc::new(Mutex::new(Vec::new())));
    let launcher = CaptureLauncher {
        inner: FakeLauncher { log: Arc::default(), script: Script::default() },
        env: env.clone(),
        launch_env: launch_env.clone(),
    };
    let manager = DebugManager::with_launcher(Arc::new(LanguageRegistry::from_configs(Vec::new())), Arc::new(launcher));
    let (owner, _) = recording_owner("main");
    let config = LaunchConfig {
        name: "Go".into(),
        adapter: "delve".into(),
        request: "launch".into(),
        program: Some("/project".into()),
        args: vec![],
        cwd: None,
        env: BTreeMap::from([("PATH".into(), "/chosen/go/bin".into()), ("GOROOT".into(), "/chosen/go".into())]),
        extra_json: Some(json!({"mode":"debug"}).to_string()),
        elevated: false,
    };
    let id = manager.start(config, owner).await.unwrap();
    assert!(env.lock().contains(&("PATH".into(), "/chosen/go/bin".into())));
    assert!(env.lock().contains(&("GOROOT".into(), "/chosen/go".into())));
    assert_eq!(*launch_env.lock(), ["GOROOT", "PATH"]);
    manager.stop(id).await.unwrap();
}

/// Go Remote / Python remote: the adapter runs on another machine (`dlv --headless`,
/// `debugpy --listen`); `debugServer: "host:port"` connects there instead of spawning one.
#[tokio::test]
async fn connects_to_remote_debug_server_by_host() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let log: Log = Arc::default();
    let server_log = log.clone();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        fake_adapter(stream, server_log, Script::default()).await;
    });
    let (owner, _events) = recording_owner("main");
    let manager = DebugManager::new(Arc::new(LanguageRegistry::from_configs(Vec::new())));
    let config = LaunchConfig {
        name: "Remote".into(),
        adapter: "delve".into(),
        request: "attach".into(),
        program: None,
        args: vec![],
        cwd: Some(std::env::temp_dir().into()),
        env: BTreeMap::new(),
        extra_json: Some(
            json!({"debugServer": format!("localhost:{port}"), "mode": "remote", "substitutePath": [{"from": "/src", "to": "/app"}]})
                .to_string(),
        ),
        elevated: false,
    };
    let id = manager.start(config, owner).await.unwrap();
    let attach = log.lock().iter().find(|m| m["command"] == "attach").cloned().unwrap();
    assert_eq!(attach["arguments"]["mode"], "remote");
    assert_eq!(attach["arguments"]["substitutePath"][0]["to"], "/app");
    assert!(attach["arguments"].get("debugServer").is_none(), "consumed by the client");
    manager.stop(id).await.unwrap();
}

fn requests(h: &Harness, command: &str) -> Vec<Value> {
    h.log
        .lock()
        .iter()
        .filter(|m| m["command"] == command && m["type"] == "request")
        .map(|m| m["arguments"].clone())
        .collect()
}

fn function_bp(name: &str, enabled: bool) -> FunctionBreakpoint {
    FunctionBreakpoint {
        name: name.into(),
        path: Some("/w/B.java".into()),
        condition: None,
        hit_condition: None,
        enabled,
    }
}

fn data_bp(data_id: &str, enabled: bool) -> DataBreakpoint {
    DataBreakpoint {
        data_id: data_id.into(),
        path: Some("/w/B.java".into()),
        access_type: None,
        condition: None,
        hit_condition: None,
        enabled,
    }
}

fn console_lines(h: &Harness) -> Vec<String> {
    h.events
        .lock()
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Debug { event: DebugEvent::Output { category, output }, .. } if category == "console" => {
                Some(output.clone())
            }
            _ => None,
        })
        .collect()
}

fn state(message: Option<&str>) -> BreakpointState {
    BreakpointState { line: 0, verified: false, message: message.map(str::to_owned) }
}

#[tokio::test]
async fn unsupported_method_and_field_breakpoints_say_why_they_do_not_stop() {
    let h = harness(Script { no_special_breakpoints: true, ..Script::default() });
    let cond = FunctionBreakpoint { condition: Some("n > 1".into()), ..function_bp("com.a.B#run", true) };
    // A class without a package, and names from other languages' files and the Breakpoints dialog.
    let python = FunctionBreakpoint { path: Some("/w/a.py".into()), ..function_bp("parse", true) };
    let ruby = FunctionBreakpoint { path: None, ..function_bp("Order#paid?", true) };
    let functions = vec![cond, function_bp("com.a.B#off", false), function_bp("Main#main", true), python, ruby];
    let data = vec![data_bp("com.a.B#count", true), data_bp("com.a.B#off", false)];
    let before = h.manager.set_function_breakpoints(&h.owner.key, functions.clone()).await.unwrap();
    assert_eq!(before, [state(None), state(Some("Disabled")), state(None), state(None), state(None)], "no session yet");
    h.manager.set_data_breakpoints(&h.owner.key, data.clone()).await.unwrap();

    let id = h.start(LaunchConfig { adapter: adapter::JAVA_ANALYZER.into(), ..config() }).await.unwrap();
    assert_eq!(
        console_lines(&h),
        [
            "Method breakpoints are not supported by java-analyzer: com.a.B#run, Main#main\n",
            "Field watchpoints are not supported by java-analyzer: com.a.B#count\n"
        ],
        "only enabled ones, from Java files"
    );
    let reason = state(Some("Method breakpoints are not supported by this debugger"));
    assert_eq!(
        h.manager.set_function_breakpoints(&h.owner.key, functions).await.unwrap(),
        [reason.clone(), state(Some("Disabled")), reason.clone(), reason.clone(), reason]
    );
    assert_eq!(
        h.manager.set_data_breakpoints(&h.owner.key, data).await.unwrap(),
        [state(Some("Field watchpoints are not supported by this debugger")), state(Some("Disabled"))]
    );
    assert_eq!(console_lines(&h).len(), 2, "said once, at the start");
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn nothing_is_said_without_an_unsupported_breakpoint() {
    let h = harness(Script { no_special_breakpoints: true, ..Script::default() });
    h.manager.set_function_breakpoints(&h.owner.key, vec![function_bp("com.a.B#run", false)]).await.unwrap();
    h.start(LaunchConfig { adapter: adapter::JAVA_ANALYZER.into(), ..config() }).await.unwrap();
    // Java's are no news in another language's session.
    h.manager.set_function_breakpoints(&h.owner.key, vec![function_bp("com.a.B#run", true)]).await.unwrap();
    h.start(LaunchConfig { adapter: "js-debug".into(), ..config() }).await.unwrap();
    assert_eq!(console_lines(&h), [""; 0]);

    let supported = harness(Script::default());
    let list = vec![function_bp("com.a.B#run", true)];
    supported.manager.set_function_breakpoints(&supported.owner.key, list).await.unwrap();
    supported.start(LaunchConfig { adapter: "java-debug".into(), ..config() }).await.unwrap();
    assert_eq!(console_lines(&supported), [""; 0]);
}

#[tokio::test]
async fn an_ending_session_no_longer_vouches_for_method_and_field_breakpoints() {
    let h = harness(Script::default());
    let supporting = h.start(config()).await.unwrap();
    let other = h.start(config()).await.unwrap();
    {
        let session = h.manager.session(other).unwrap();
        let mut caps = session.caps.lock();
        caps["supportsFunctionBreakpoints"] = false.into();
        caps["supportsDataBreakpoints"] = false.into();
    }
    let functions = || h.manager.set_function_breakpoints(&h.owner.key, vec![function_bp("com.a.B#run", true)]);
    let data = || h.manager.set_data_breakpoints(&h.owner.key, vec![data_bp("com.a.B#count", true)]);
    assert!(functions().await.unwrap()[0].verified && data().await.unwrap()[0].verified, "one of them supports both");

    // The UI hears that the program ended before the session is gone.
    h.manager.session(supporting).unwrap().terminated.store(true, Ordering::Release);
    assert_eq!(functions().await.unwrap(), [state(Some("Method breakpoints are not supported by this debugger"))]);
    assert_eq!(data().await.unwrap(), [state(Some("Field watchpoints are not supported by this debugger"))]);
}

#[tokio::test]
async fn function_and_data_breakpoints_set_when_their_class_loads_are_announced() {
    let h = harness(Script { late_special_breakpoints: true, ..Script::default() });
    let functions =
        vec![function_bp("com.a.B#off", false), function_bp("com.a.B#run", true), function_bp("com.a.B#run", true)];
    h.manager.set_function_breakpoints(&h.owner.key, functions).await.unwrap();
    h.manager.set_data_breakpoints(&h.owner.key, vec![data_bp("com.a.B#count", true)]).await.unwrap();
    h.start(config()).await.unwrap();
    for overload in [1, 2] {
        h.wait_event(|e| {
            matches!(e, DebugEvent::FunctionBreakpointChanged { index, name, verified: true, .. } if (*index, name.as_str()) == (overload, "com.a.B#run"))
        })
        .await;
    }
    h.wait_event(|e| {
        matches!(e, DebugEvent::DataBreakpointChanged { index: 0, data_id, verified: true, .. } if data_id == "com.a.B#count")
    })
    .await;
    let removed = |e: &IdeEvent| matches!(e, IdeEvent::Debug { event: DebugEvent::FunctionBreakpointChanged { message: Some(m), .. }, .. } if m == "removed");
    assert!(!h.events.lock().iter().any(removed), "GDB describes a deleted breakpoint as it was before");
}

#[tokio::test]
async fn function_and_data_breakpoints_are_stored_and_sent() {
    let h = harness(Script::default());
    let cond = FunctionBreakpoint { condition: Some("n > 1".into()), ..function_bp("com.a.B#run", true) };
    let states = h.manager.set_function_breakpoints(&h.owner.key, vec![cond, function_bp("off", false)]).await.unwrap();
    assert!(!states[0].verified && states[1].message.as_deref() == Some("Disabled"), "no session yet");
    let watch = DataBreakpoint {
        data_id: "Req#count".into(),
        path: None,
        access_type: Some("write".into()),
        condition: None,
        hit_condition: Some("2".into()),
        enabled: true,
    };
    h.manager.set_data_breakpoints(&h.owner.key, vec![watch]).await.unwrap();

    let id = h.start(config()).await.unwrap();
    assert_eq!(
        requests(&h, "setFunctionBreakpoints"),
        [json!({"breakpoints": [{"name": "com.a.B#run", "condition": "n > 1"}]})],
        "sent during configuration, disabled omitted"
    );
    assert_eq!(
        requests(&h, "setDataBreakpoints"),
        [json!({"breakpoints": [{"dataId": "Req#count", "accessType": "write", "hitCondition": "2"}]})]
    );
    let order = h.commands();
    let pos = |c: &str| order.iter().position(|x| x == c).unwrap();
    assert!(pos("setFunctionBreakpoints") < pos("configurationDone"));

    let states = h
        .manager
        .set_function_breakpoints(&h.owner.key, vec![function_bp("missing", true), function_bp("ok", true)])
        .await
        .unwrap();
    assert_eq!((states[0].verified, states[1].verified), (false, true), "live states from the session");

    let info = h.manager.data_breakpoint_info(id, 101, "count".into(), Some(10)).await.unwrap();
    assert_eq!(info.data_id.as_deref(), Some("Req#count"));
    assert_eq!(info.access_types, ["write", "read"]);
    assert_eq!(
        h.request("dataBreakpointInfo")["arguments"],
        json!({"name": "count", "variablesReference": 101, "frameId": 10})
    );

    let caps = h.manager.capabilities(id).unwrap();
    assert!(caps.function_breakpoints && caps.data_breakpoints && caps.restart_frame && caps.step_in_targets);
    assert!(caps.set_value && !caps.log_points);
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn memory_view_reads_memory_from_a_reference() {
    let h = harness(Script { read_memory: true, ..Script::default() });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    assert_eq!(
        h.request("initialize")["arguments"]["supportsMemoryReferences"],
        true,
        "adapters only send references when asked"
    );
    assert!(h.manager.capabilities(id).unwrap().read_memory);

    let pointer = h.manager.evaluate_in(id, Some(10), "&msg[0]".into(), Some("watch".into())).await.unwrap();
    assert_eq!(pointer.memory_reference.as_deref(), Some("0x1000"));
    let plain = h.manager.evaluate(id, Some(10), "n".into()).await.unwrap();
    assert_eq!(plain.memory_reference, None);

    let block = h.manager.read_memory(id, "0x1000".into(), 0, 8).await.unwrap();
    assert_eq!(block, MemoryBlock { address: "0x1000".into(), data: (0..8).collect(), unreadable_bytes: 0 });
    assert_eq!(h.request("readMemory")["arguments"], json!({"memoryReference": "0x1000", "offset": 0, "count": 8}));

    // Paging back and forth goes through `offset` on the same reference; the end of the mapping
    // comes back as unreadable bytes.
    let block = h.manager.read_memory(id, "0x1000".into(), 8, 16).await.unwrap();
    assert_eq!((block.address.as_str(), block.data.len(), block.unreadable_bytes), ("0x1008", 8, 8));
    assert_eq!(block.data[0], 0x08);

    // Unmapped memory is the adapter's error, and the session goes on.
    let err = h.manager.read_memory(id, "0x1000".into(), 0x20, 16).await.unwrap_err();
    assert!(err.to_string().contains("Cannot access memory at address 0x1020"), "{err}");
    assert!(!h.manager.threads(id).await.unwrap().is_empty());

    let _ = h.manager.read_memory(id, "0x1000".into(), 0, u32::MAX).await;
    let last = h.log.lock().iter().rev().find(|m| m["command"] == "readMemory").cloned().unwrap();
    assert_eq!(last["arguments"]["count"], MAX_READ, "one read never asks for more than a few pages");
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn java_repl_executes_assignment_statements_through_set_variable() {
    let h = harness(Script { java_assignment_values: true, ..Script::default() });
    let id = h.start(LaunchConfig { adapter: adapter::JAVA_ANALYZER.into(), ..config() }).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    h.manager.stack_trace(id, 1).await.unwrap();

    let array = h.manager.evaluate_in(id, Some(10), r#"args[1] = "sadas";"#.into(), Some("repl".into())).await.unwrap();
    assert_eq!(array.name, r#"args[1] = "sadas";"#);
    {
        let log = h.log.lock();
        let evaluate =
            log.iter().find(|m| m["command"] == "evaluate" && m["arguments"]["expression"] == "args").unwrap();
        assert_eq!(evaluate["arguments"], json!({"expression": "args", "context": "repl", "frameId": 10}));
        let set = log.iter().find(|m| m["command"] == "setVariable").unwrap();
        assert_eq!(set["arguments"], json!({"variablesReference": 300, "name": "1", "value": r#""sadas""#}));
    }

    h.manager
        .evaluate_in(id, Some(10), "{ x = 4; service.refresh(); x = x + 1; }".into(), Some("repl".into()))
        .await
        .unwrap();
    let sets: Vec<Value> = requests(&h, "setVariable");
    assert_eq!(sets[1], json!({"variablesReference": 100, "name": "x", "value": "4"}));
    assert_eq!(sets[2], json!({"variablesReference": 100, "name": "x", "value": "x + 1"}));

    {
        let log = h.log.lock();
        let commands: Vec<&str> = log
            .iter()
            .filter_map(|m| match m["command"].as_str()? {
                "setVariable" => m["arguments"]["value"].as_str(),
                "evaluate" => m["arguments"]["expression"].as_str(),
                _ => None,
            })
            .collect();
        assert_eq!(commands, ["args", r#""sadas""#, "4", "service.refresh()", "x + 1"]);
    }

    let evaluations = requests(&h, "evaluate").len();
    assert!(h.manager.evaluate_in(id, Some(11), "lookup().field = x".into(), Some("repl".into())).await.is_err());
    assert!(h.manager.evaluate_in(id, Some(11), "args[1] = x".into(), Some("repl".into())).await.is_err());
    assert_eq!(requests(&h, "evaluate").len(), evaluations, "an unsupported frame must not invoke receiver methods");
    for (input, context) in [("x = 3; if (true) x = 5;", "repl"), ("x = 3", "watch")] {
        let _ = h.manager.evaluate_in(id, Some(10), input.into(), Some(context.into())).await;
        assert_eq!(requests(&h, "evaluate").last().unwrap()["expression"], input);
    }
    assert_eq!(requests(&h, "setVariable").len(), 3);
    let result =
        h.manager.evaluate_in(id, Some(10), "{ service.refresh(); }".into(), Some("repl".into())).await.unwrap();
    assert_eq!(result.evaluate_name, None);
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn java_repl_aborts_before_index_evaluation_when_the_receiver_outlives_the_stop() {
    let release = Arc::new(tokio::sync::Notify::new());
    let h = harness(Script {
        java_assignment_values: true,
        java_resume_during_request: Some(("evaluate", release.clone())),
        ..Script::default()
    });
    let id = h.start(LaunchConfig { adapter: adapter::JAVA_ANALYZER.into(), ..config() }).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { thread_id: 1, .. })).await;
    h.manager.stack_trace(id, 1).await.unwrap();

    let mgr = h.manager.clone();
    let pending =
        tokio::spawn(async move { mgr.evaluate(id, Some(10), "args[nextIndex()] = replacement()".into()).await });
    h.wait_event(|e| matches!(e, DebugEvent::Continued { thread_id: 1, .. })).await;
    release.notify_one();
    let result = pending.await.unwrap();
    assert!(result.unwrap_err().message.contains("evaluation frame"));
    let evals = requests(&h, "evaluate");
    assert_eq!(evals.len(), 1);
    assert_eq!(evals[0]["expression"], "args");
    assert!(requests(&h, "setVariable").is_empty());
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn java_repl_does_not_write_a_resumed_locals_frame_while_another_thread_is_paused() {
    let release = Arc::new(tokio::sync::Notify::new());
    let h = harness(Script { java_resume_during_request: Some(("variables", release.clone())), ..Script::default() });
    let id = h.start(LaunchConfig { adapter: adapter::JAVA_ANALYZER.into(), ..config() }).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { thread_id: 2, .. })).await;
    h.manager.stack_trace(id, 1).await.unwrap();

    let mgr = h.manager.clone();
    let pending = tokio::spawn(async move { mgr.evaluate(id, Some(10), "x = 4;".into()).await });
    h.wait_event(|e| matches!(e, DebugEvent::Continued { thread_id: 1, .. })).await;
    assert_eq!(h.manager.session(id).unwrap().suspended.stopped_thread(), Some(2));
    release.notify_one();
    assert!(pending.await.unwrap().unwrap_err().message.contains("evaluation frame"));
    assert!(requests(&h, "setVariable").is_empty());
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn memory_view_says_when_the_adapter_cannot_read_memory() {
    let h = harness(Script::default());
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    assert!(!h.manager.capabilities(id).unwrap().read_memory);
    let err = h.manager.read_memory(id, "0x1000".into(), 0, 16).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    assert!(err.to_string().contains("debug adapter `debugpy` cannot read memory"), "{err}");
    assert!(!h.commands().iter().any(|c| c == "readMemory"), "nothing is sent to an adapter without support");
    h.manager.stop(id).await.unwrap();
}

#[test]
fn variables_keep_their_memory_reference() {
    let v = variable_from(
        &json!({"name": "words", "value": "0x4010", "variablesReference": 3, "memoryReference": "0x4010"}),
    );
    assert_eq!(v.memory_reference.as_deref(), Some("0x4010"));
    assert_eq!(variable_from(&json!({"name": "n", "value": "1", "memoryReference": ""})).memory_reference, None);
    let json = serde_json::to_value(variable_from(&json!({"name": "n", "value": "1"}))).unwrap();
    assert!(json.get("memoryReference").is_none(), "absent, not null, for the UI's optional field");
}

#[tokio::test]
async fn disassembly_reads_instructions_around_the_instruction_pointer() {
    let h = harness(Script { disassemble: Some(FakeDisassembler::Lldb), ..Script::default() });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let caps = h.manager.capabilities(id).unwrap();
    assert!(caps.disassemble && caps.instruction_stepping);

    let list = h.manager.disassemble(id, "0x1010".into(), 2, 5).await.unwrap();
    let addresses: Vec<&str> = list.iter().map(|i| i.address.as_str()).collect();
    assert_eq!(addresses, ["0x1008", "0x100c", "0x1010", "0x1014", "0x1018"]);
    assert_eq!((list[2].instruction.as_str(), list[2].bytes.as_deref()), ("insn 4", Some("90909090")));
    assert_eq!(
        requests(&h, "disassemble")[0],
        json!({"memoryReference": "0x1010", "offset": 0, "instructionOffset": -2, "instructionCount": 5, "resolveSymbols": true})
    );

    // Before the first mapped instruction the adapter pads; the padding is not shown.
    let list = h.manager.disassemble(id, "0x1004".into(), 4, 6).await.unwrap();
    let addresses: Vec<&str> = list.iter().map(|i| i.address.as_str()).collect();
    assert_eq!(addresses, ["0x1000", "0x1004", "0x1008"]);

    let _ = h.manager.disassemble(id, "0x1000".into(), 0, u32::MAX).await;
    assert_eq!(requests(&h, "disassemble").last().unwrap()["instructionCount"], MAX_INSTRUCTIONS);
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn disassembly_starts_at_the_instruction_pointer_when_the_adapter_cannot_go_back() {
    let h = harness(Script { disassemble: Some(FakeDisassembler::Gdb), ..Script::default() });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    // GDB's answer to "4 before" leaves out the instruction pointer; the view asks again from it.
    let list = h.manager.disassemble(id, "0x1010".into(), 4, 10).await.unwrap();
    assert_eq!(list.first().map(|i| i.address.as_str()), Some("0x1010"));
    assert_eq!(list.len(), 6);
    let offsets: Vec<Value> = requests(&h, "disassemble").iter().map(|r| r["instructionOffset"].clone()).collect();
    assert_eq!(offsets, [json!(-4), json!(0)]);
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn instruction_steps_send_the_granularity_and_line_steps_do_not() {
    let h = harness(Script { disassemble: Some(FakeDisassembler::Lldb), ..Script::default() });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    h.manager.step_instruction(id, 1, StepKind::Into).await.unwrap();
    assert_eq!(requests(&h, "stepIn").last().unwrap(), &json!({"threadId": 1, "granularity": "instruction"}));
    h.manager.step(id, 1, StepKind::Over).await.unwrap();
    assert_eq!(requests(&h, "next").last().unwrap(), &json!({"threadId": 1}));
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn disassembly_and_instruction_steps_say_when_the_adapter_cannot() {
    let h = harness(Script::default());
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let caps = h.manager.capabilities(id).unwrap();
    assert!(!caps.disassemble && !caps.instruction_stepping);
    let err = h.manager.disassemble(id, "0x1000".into(), 0, 16).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    assert!(err.to_string().contains("debug adapter `debugpy` cannot disassemble"), "{err}");
    let err = h.manager.step_instruction(id, 1, StepKind::Over).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    let sent = h.commands();
    assert!(!sent.iter().any(|c| c == "disassemble" || c == "next"), "nothing is sent to an adapter without support");
    h.manager.stop(id).await.unwrap();
}

#[test]
fn frames_keep_their_instruction_pointer() {
    let f = frame_from(&json!({"id": 1, "name": "atoi", "line": 0, "instructionPointerReference": "0x7ffff7c4a2e0"}));
    assert_eq!(f.instruction_pointer_reference.as_deref(), Some("0x7ffff7c4a2e0"));
    let json = serde_json::to_value(frame_from(&json!({"id": 1, "name": "main"}))).unwrap();
    assert!(json.get("instructionPointerReference").is_none());
}

#[test]
fn frames_drop_pseudo_paths_of_referenced_sources() {
    let frame = |path: &str, reference: i64| {
        frame_from(&json!({"id": 1, "name": "f", "line": 1,
            "source": {"path": path, "sourceReference": reference}}))
        .path
    };
    let lldb = "/usr/lib/swift/libswiftCore.dylib`swift_willThrow";
    assert_eq!(frame(lldb, 1), None, "lldb-dap disassembly");
    assert_eq!(frame(lldb, 0).as_deref(), Some(Path::new(lldb)), "no reference: kept as sent");
    let here = env!("CARGO_MANIFEST_DIR");
    assert_eq!(frame(here, 3).as_deref(), Some(Path::new(here)), "an existing file");
    assert!(frame("jdt://contents/rt.jar/java.lang/String.class", 2).is_some(), "not a file path");
}

#[tokio::test]
async fn smart_step_into_and_reset_frame() {
    let h = harness(Script::default());
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let targets = h.manager.step_in_targets(id, 10).await.unwrap();
    assert_eq!(targets.len(), 2);
    assert_eq!(
        targets[0],
        StepInTarget { id: 1, label: "parse()".into(), line: Some(4), column: Some(8), end_column: Some(15) }
    );
    assert_eq!(targets[1].line, None);
    h.manager.step_in_target(id, 1, 2).await.unwrap();
    assert_eq!(requests(&h, "stepIn").last().unwrap(), &json!({"threadId": 1, "targetId": 2}));

    h.manager.restart_frame(id, 11).await.unwrap();
    assert_eq!(h.request("restartFrame")["arguments"], json!({"frameId": 11}));
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { reason, .. } if reason == "restart")).await;
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn set_next_statement_moves_the_execution_point() {
    let h = harness(Script::default());
    let path = PathBuf::from("/p/a.py");
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    assert!(h.manager.capabilities(id).unwrap().goto_targets);

    h.manager.set_next_statement(id, 1, path.clone(), 9).await.unwrap();
    assert_eq!(
        h.request("gotoTargets")["arguments"],
        json!({"source": {"path": "/p/a.py", "name": "a.py"}, "line": 10})
    );
    assert_eq!(requests(&h, "goto"), [json!({"threadId": 1, "targetId": 10})]);
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { reason, .. } if reason == "goto")).await;
    assert!(!h.commands().contains(&"continue".to_owned()));

    let none = h.manager.set_next_statement(id, 1, path.clone(), 98).await.unwrap_err();
    assert!(none.message.contains("line 99"), "{}", none.message);
    assert_eq!(requests(&h, "goto").len(), 1, "no target, nothing to go to");

    let refused = h.manager.set_next_statement(id, 1, path, 97).await.unwrap_err();
    assert!(refused.message.contains("middle of a block"), "{}", refused.message);
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn set_next_statement_is_not_offered_for_codelldb() {
    let h = harness(Script::default());
    let id = h.start(LaunchConfig { adapter: "codelldb".into(), ..config() }).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    assert!(!h.manager.capabilities(id).unwrap().goto_targets);
    h.manager.set_next_statement(id, 1, PathBuf::from("/p/a.rs"), 9).await.unwrap_err();
    assert!(!h.commands().contains(&"gotoTargets".to_owned()));
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn force_stepping_suspends_breakpoints_until_the_next_stop() {
    let h = harness(Script::default());
    let a = PathBuf::from("/p/a.py");
    let b = PathBuf::from("/p/b.py");
    h.manager.set_breakpoints(&h.owner.key, a.clone(), vec![bp(1)]).await.unwrap();
    h.manager.set_breakpoints(&h.owner.key, b.clone(), vec![bp(3)]).await.unwrap();
    h.manager
        .set_breakpoints(&h.owner.key, PathBuf::from("/p/off.py"), vec![Breakpoint { enabled: false, ..bp(5) }])
        .await
        .unwrap();
    h.manager.set_function_breakpoints(&h.owner.key, vec![function_bp("run", true)]).await.unwrap();
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let sent_for = |path: &str| -> Vec<Value> {
        requests(&h, "setBreakpoints")
            .into_iter()
            .filter(|r| r["source"]["path"] == path)
            .map(|r| r["breakpoints"].clone())
            .collect()
    };

    h.manager.force_step_over(id, 1).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { reason, .. } if reason == "step")).await;
    for _ in 0..100 {
        if sent_for("/p/b.py").len() >= 3 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(sent_for("/p/b.py"), [json!([{"line": 4}]), json!([]), json!([{"line": 4}])], "muted, then restored");
    let functions = requests(&h, "setFunctionBreakpoints");
    assert_eq!(functions[1], json!({"breakpoints": []}));
    assert_eq!(functions[2], json!({"breakpoints": [{"name": "run"}]}));

    // Force run to cursor: only the temporary breakpoint stays in the target file.
    h.manager.run_to(id, 1, a.clone(), 9, true).await.unwrap();
    assert_eq!(sent_for("/p/a.py").last().unwrap(), &json!([{"line": 10}]));
    assert_eq!(sent_for("/p/b.py").last().unwrap(), &json!([]));
    assert!(sent_for("/p/off.py").is_empty(), "nothing enabled there, nothing to suspend or restore");
}

#[tokio::test]
async fn startup_sends_every_file_at_once_and_skips_files_with_nothing_enabled() {
    let h = harness(Script { hold_set_breakpoints: 2, ..Script::default() });
    h.manager.set_breakpoints(&h.owner.key, PathBuf::from("/p/a.py"), vec![bp(1)]).await.unwrap();
    h.manager.set_breakpoints(&h.owner.key, PathBuf::from("/p/b.py"), vec![bp(3)]).await.unwrap();
    let off = PathBuf::from("/p/off.py");
    h.manager.set_breakpoints(&h.owner.key, off.clone(), vec![Breakpoint { enabled: false, ..bp(5) }]).await.unwrap();
    // Waiting for each answer before the next request would stall until the request timeout.
    tokio::time::timeout(Duration::from_secs(5), h.start(config())).await.expect("requests pipelined").unwrap();
    let paths: Vec<Value> = requests(&h, "setBreakpoints").into_iter().map(|r| r["source"]["path"].clone()).collect();
    assert_eq!(paths, [json!("/p/a.py"), json!("/p/b.py")]);
    assert_eq!(
        h.manager.breakpoint_states(&off),
        [BreakpointState { line: 5, verified: false, message: Some("Disabled".into()) }]
    );
}

#[tokio::test]
async fn sessions_get_only_their_windows_breakpoints_and_a_replaced_list_drops_stale_files() {
    let h = harness(Script::default());
    let other = "project-2";
    h.manager.set_breakpoints(other, PathBuf::from("/p/other.py"), vec![bp(1)]).await.unwrap();
    h.manager.set_function_breakpoints(other, vec![function_bp("elsewhere", true)]).await.unwrap();
    let stale = PathBuf::from("/p/stale.py");
    h.manager.set_breakpoints(&h.owner.key, stale.clone(), vec![bp(2)]).await.unwrap();
    let id = h.start(config()).await.unwrap();
    let paths = || -> Vec<(Value, Value)> {
        requests(&h, "setBreakpoints")
            .into_iter()
            .map(|r| (r["source"]["path"].clone(), r["breakpoints"].clone()))
            .collect()
    };
    assert_eq!(paths(), [(json!("/p/stale.py"), json!([{"line": 3}]))], "another window's file is not sent");
    assert!(requests(&h, "setFunctionBreakpoints").is_empty(), "nor its method breakpoints");

    // The window's list no longer has the stale file (#6116): replacing clears it in the session...
    let kept = PathBuf::from("/p/kept.py");
    h.manager.replace_breakpoints(&h.owner.key, BTreeMap::from([(kept.clone(), vec![bp(4)])])).await.unwrap();
    assert_eq!(paths()[1..], [(json!("/p/stale.py"), json!([])), (json!("/p/kept.py"), json!([{"line": 5}]))]);
    // ...unchanged files are not sent again...
    h.manager.replace_breakpoints(&h.owner.key, BTreeMap::from([(kept.clone(), vec![bp(4)])])).await.unwrap();
    assert_eq!(paths().len(), 3);
    h.manager.stop(id).await.unwrap();
    // ...and the next session gets only what the window lists.
    let h2 = harness(Script::default());
    h2.manager.set_breakpoints(&h2.owner.key, stale.clone(), vec![bp(2)]).await.unwrap();
    h2.manager.replace_breakpoints(&h2.owner.key, BTreeMap::new()).await.unwrap();
    h2.start(config()).await.unwrap();
    assert!(requests(&h2, "setBreakpoints").is_empty());
}

#[tokio::test]
async fn hot_reload_sends_its_reason_and_reports_the_flutter_app() {
    let h = harness(Script::default());
    let id = h.start(config()).await.unwrap();
    h.manager.hot_reload(id, HotReloadReason::Manual).await.unwrap();
    h.manager.hot_reload(id, HotReloadReason::Save).await.unwrap();
    let reasons: Vec<_> = requests(&h, "hotReload").iter().map(|args| args["reason"].clone()).collect();
    assert_eq!(reasons, [json!("manual"), json!("save")]);
    h.wait_event(|e| matches!(e, DebugEvent::FlutterAppStarted)).await;
}

#[tokio::test]
async fn flutter_events_need_a_flutter_app() {
    let h = harness(Script::default());
    let id = h.start(config()).await.unwrap();
    h.manager.hot_restart(id).await.unwrap();
    let navigate = h.wait_event(|e| matches!(e, DebugEvent::FlutterNavigate { .. })).await;
    let DebugEvent::FlutterNavigate { path, line, column } = navigate else { unreachable!() };
    assert_eq!((path.as_ref(), line, column), (Path::new("/a b/main.dart"), 2, 4));
    let events = h.events.lock();
    let count = |want: fn(&DebugEvent) -> bool| {
        events.iter().filter(|e| matches!(e, IdeEvent::Debug { event, .. } if want(event))).count()
    };
    assert_eq!(
        count(
            |e| matches!(e, DebugEvent::FlutterVmService { uri, device } if uri == "ws://127.0.0.1:1/t=/ws" && device.as_deref() == Some("d1"))
        ),
        1
    );
    assert_eq!(count(|e| matches!(e, DebugEvent::FlutterNavigate { .. })), 1);
}

#[tokio::test]
async fn hot_swap_needs_an_adapter_that_can_redefine_classes() {
    let h = harness(Script::default());
    let id = h.start(config()).await.unwrap();
    assert!(!h.manager.capabilities(id).unwrap().hot_code_replace);
    let err = h.manager.redefine_classes(id, None, None).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);

    let java = LaunchConfig { adapter: "java-debug".into(), extra_json: None, ..config() };
    let id = h.start(java).await.unwrap();
    assert!(h.manager.capabilities(id).unwrap().hot_code_replace);
    let result = h.manager.redefine_classes(id, None, None).await.unwrap();
    assert_eq!(result, HotSwapResult { changed_classes: vec!["com.x.App".into()], error_message: None });
    match h
        .wait_event(|e| matches!(e, DebugEvent::HotCodeReplace { change_type, .. } if change_type == "BUILD_COMPLETE"))
        .await
    {
        DebugEvent::HotCodeReplace { message, .. } => assert_eq!(message, "Build completed"),
        other => panic!("{other:?}"),
    }
    let failed = hot_swap_result(&json!({"changedClasses": [], "errorMessage": "boom"}));
    assert_eq!(failed.error_message.as_deref(), Some("boom"));
}

#[tokio::test]
async fn java_analyzer_hot_swap_passes_the_output_directories() {
    let h = harness(Script::default());
    let analyzer = LaunchConfig { adapter: "java-analyzer".into(), extra_json: None, ..config() };
    let id = h.start(analyzer).await.unwrap();
    assert!(h.manager.capabilities(id).unwrap().hot_code_replace);

    // The adapter finds what changed in these directories itself.
    h.manager.redefine_classes(id, Some(vec!["/p/app/target/classes".into()]), None).await.unwrap();
    assert_eq!(requests(&h, "redefineClasses").last(), Some(&json!({"outputDirs": ["/p/app/target/classes"]})));

    // Without directories it falls back to the ones it recorded when the session started.
    h.manager.redefine_classes(id, None, None).await.unwrap();
    assert_eq!(requests(&h, "redefineClasses").last(), Some(&json!({})));

    // The class files the build wrote are reloaded as they are.
    h.manager.redefine_classes(id, None, Some(vec!["/p/app/out/A.class".into()])).await.unwrap();
    assert_eq!(requests(&h, "redefineClasses").last(), Some(&json!({"classFiles": ["/p/app/out/A.class"]})));
}

#[test]
fn java_analyzer_hot_swap_reports_redefined_and_failed_classes() {
    let result = java_analyzer_hot_swap_result(&json!({
        "classes": [
            {"name": "com.x.A", "status": "redefined"},
            {"name": "com.x.B", "status": "failed", "message": "ADD_METHOD_NOT_IMPLEMENTED"},
        ],
        "notLoaded": 1,
    }));
    assert_eq!(result.changed_classes, ["com.x.A"]);
    assert_eq!(result.error_message.as_deref(), Some("com.x.B: ADD_METHOD_NOT_IMPLEMENTED"));
}

/// A loopback port nothing listens on until `listen` is called on the socket, and that no parallel
/// test can bind meanwhile. A port picked by binding to 0 and closing the listener can be taken
/// by another test before the code under test connects to it.
fn reserved_port() -> (tokio::net::TcpSocket, u16) {
    // Without SO_REUSEADDR, which every `TcpListener::bind` sets: no other socket may bind it.
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.bind(([127, 0, 0, 1], 0).into()).unwrap();
    let port = socket.local_addr().unwrap().port();
    (socket, port)
}

/// An editor that starts listening on the reserved port after `delay` and serves one session.
#[cfg(unix)]
fn fake_editor(socket: tokio::net::TcpSocket, delay: Duration, log: Log) {
    tokio::spawn(async move {
        tokio::time::sleep(delay).await;
        let listener = socket.listen(1).unwrap();
        let (stream, _) = listener.accept().await.unwrap();
        // Closed once its session is accepted, so a later start finds no editor open.
        drop(listener);
        fake_adapter(stream, log, Script::default()).await;
    });
}

#[tokio::test]
async fn a_reserved_port_cannot_be_taken_by_a_parallel_test() {
    let (_socket, port) = reserved_port();
    assert!(tokio::net::TcpListener::bind(("127.0.0.1", port)).await.is_err(), "port {port} is still free to bind");
}

fn godot_registry(port: u16, command: &str, args: &[&str]) -> Arc<LanguageRegistry> {
    let lang = ide_language::LanguageConfig {
        id: ide_core::LanguageId::new("gdscript"),
        name: "GDScript".into(),
        extensions: vec!["gd".into()],
        filenames: vec![],
        first_line: None,
        line_comment: None,
        block_comment: None,
        indent: None,
        ui_mode: None,
        framework_ui_modes: Vec::new(),
        framework_files: Vec::new(),
        formatter: None,
        scratch_template: None,
        injections: false,
        rainbow_brackets: Default::default(),
        editing: Default::default(),
        tree_sitter: None,
        language_servers: vec![],
        debugger: Some(ide_language::DebuggerConfig {
            adapter: "godot".into(),
            command: command.into(),
            args: args.iter().map(|a| (*a).to_owned()).collect(),
            transport: "tcp".into(),
            connect: Some(format!("127.0.0.1:{port}")),
            install_hint: Some("Open the project in the Godot editor".into()),
            resolve_lazy_variables: false,
            pinned: None,
        }),
    };
    Arc::new(LanguageRegistry::from_configs(vec![lang]))
}

fn godot_launch(project: &std::path::Path) -> LaunchConfig {
    LaunchConfig {
        name: "Main Scene".into(),
        adapter: "godot".into(),
        request: "launch".into(),
        program: None,
        args: vec![],
        cwd: Some(project.to_path_buf().into()),
        env: BTreeMap::new(),
        extra_json: Some(json!({"project": project, "scene": "main"}).to_string()),
        elevated: false,
    }
}

/// Godot's debug adapter runs inside the editor (port 6006): an open editor is
/// used as is, nothing is started.
#[tokio::test]
async fn godot_connects_to_the_editor_adapter() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let log: Log = Arc::default();
    let server_log = log.clone();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        fake_adapter(stream, server_log, Script::default()).await;
    });
    let (owner, _events) = recording_owner("main");
    let manager = DebugManager::new(godot_registry(port, "openidea-no-such-godot", &[]));
    let project = std::env::temp_dir();
    let id = manager.start(godot_launch(&project), owner).await.unwrap();
    let launch = log.lock().iter().find(|m| m["command"] == "launch").cloned().unwrap();
    assert_eq!(launch["arguments"]["scene"], "main");
    assert_eq!(launch["arguments"]["project"], json!(std::fs::canonicalize(&project).unwrap()));
    assert!(log.lock().iter().any(|m| m["command"] == "configurationDone"));
    manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn godot_without_editor_or_executable_says_what_to_do() {
    let (_no_editor, port) = reserved_port();
    let (owner, _events) = recording_owner("main");
    let manager = DebugManager::new(godot_registry(port, "openidea-no-such-godot", &[]));
    let err = manager.start(godot_launch(&std::env::temp_dir()), owner).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::Unavailable);
    assert!(err.message.contains("Open the project in the Godot editor"), "{}", err.message);
}

/// No editor open: the command (a headless editor) is started for the project and
/// the client connects once it listens; the started process ends with the session.
#[cfg(unix)]
#[tokio::test]
async fn godot_starts_a_headless_editor_when_none_is_open() {
    let (editor, port) = reserved_port();
    let log: Log = Arc::default();
    fake_editor(editor, Duration::from_millis(300), log.clone());
    let (owner, _events) = recording_owner("main");
    // `sleep` stands in for `godot --headless --editor --path ${root} …`.
    let manager = DebugManager::new(godot_registry(port, "sleep", &["30"]));
    let id = manager.start(godot_launch(&std::env::temp_dir()), owner).await.unwrap();
    assert!(log.lock().iter().any(|m| m["command"] == "launch"));
    manager.stop(id).await.unwrap();
}

/// Godot never stops at a breakpoint given through a symlinked path (it maps scripts
/// to `res://` by its resolved project path): breakpoints and `project` go out resolved.
#[cfg(unix)]
#[tokio::test]
async fn godot_gets_resolved_paths() {
    let real = std::env::temp_dir().join(format!("openidea-godot-real-{}", std::process::id()));
    let link = std::env::temp_dir().join(format!("openidea-godot-link-{}", std::process::id()));
    std::fs::create_dir_all(&real).unwrap();
    std::fs::write(real.join("player.gd"), "extends Node\n").unwrap();
    let _ = std::fs::remove_file(&link);
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let real = std::fs::canonicalize(&real).unwrap();

    let log: Log = Arc::default();
    let (owner, _events) = recording_owner("main");
    let manager = DebugManager::with_launcher(
        godot_registry(1, "godot", &[]),
        Arc::new(FakeLauncher { log: log.clone(), script: Script::default() }),
    );
    let bp = Breakpoint {
        line: 0,
        condition: None,
        hit_condition: None,
        log_message: None,
        suspend_thread: false,
        enabled: true,
    };
    manager.set_breakpoints("main", link.join("player.gd"), vec![bp]).await.unwrap();
    let id = manager.start(godot_launch(&link), owner).await.unwrap();
    let sent = log.lock().iter().find(|m| m["command"] == "setBreakpoints").cloned().unwrap();
    assert_eq!(sent["arguments"]["source"]["path"], json!(real.join("player.gd")));
    let launch = log.lock().iter().find(|m| m["command"] == "launch").cloned().unwrap();
    assert_eq!(launch["arguments"]["project"], json!(real));
    manager.stop(id).await.unwrap();
    std::fs::remove_file(&link).ok();
    std::fs::remove_dir_all(&real).ok();
}

#[test]
fn root_and_address_placeholders() {
    let args: Vec<String> = ["--path", "${root}", "--dap-port", "${port}"].iter().map(|s| s.to_string()).collect();
    let args = adapter::substitute_port(&adapter::substitute_root(&args, std::path::Path::new("/g")), 6010);
    assert_eq!(args, ["--path", "/g", "--dap-port", "6010"]);
    assert_eq!(adapter::parse_address("127.0.0.1:6006"), Some(("127.0.0.1".into(), 6006)));
    assert_eq!(adapter::parse_address("[::1]:6006"), Some(("::1".into(), 6006)));
    assert_eq!(adapter::parse_address("6006"), None);
}

#[tokio::test]
async fn kotlin_configures_without_configuration_done_response() {
    let h = harness(Script { ignore_configuration_done: true, ..Default::default() });
    let project = tempfile::tempdir().unwrap();
    let path = project.path().join("Main.kt");
    std::fs::write(&path, "package org.example\nfun main() {}\n").unwrap();
    h.manager.set_breakpoints(&h.owner.key, path.clone(), vec![bp(1)]).await.unwrap();
    let mut config = config();
    config.adapter = kotlin::ADAPTER.into();
    config.request = "attach".into();
    config.cwd = Some(project.path().to_owned().into());
    config.extra_json = Some(json!({"projectRoot": project.path(), "hostName": "127.0.0.1", "port": 5005}).to_string());
    let id = tokio::time::timeout(Duration::from_secs(2), h.start(config)).await.unwrap().unwrap();
    let root = PathBuf::from(h.request("attach")["arguments"]["projectRoot"].as_str().unwrap());
    assert!(!root.starts_with(project.path()));
    let request = h.request("setBreakpoints");
    assert_eq!(request["arguments"]["source"]["name"], "Main.kt");
    let mapped = PathBuf::from(request["arguments"]["source"]["path"].as_str().unwrap());
    assert!(mapped.starts_with(&root));
    assert!(mapped.is_file());
    assert_eq!(h.manager.session(id).unwrap().client_path(mapped.to_str().unwrap()), Some(path));
    h.manager.stop(id).await.unwrap();
}

/// Requires a compiled no-delay reporter fixture (Main.kt, package org.example,
/// loop at line 5, println(i) at line 6), and the unmodified official adapter.
/// KOTLIN_PROBE_CONFIG is a LaunchConfig JSON file; KOTLIN_PROBE_ADAPTER is its executable.
#[tokio::test]
#[ignore = "requires official Kotlin adapter and compiled reporter fixture"]
async fn kotlin_official_release_ten_no_delay_runs() {
    let config: LaunchConfig = serde_json::from_slice(
        &std::fs::read(std::env::var("KOTLIN_PROBE_CONFIG").expect("KOTLIN_PROBE_CONFIG")).unwrap(),
    )
    .unwrap();
    let adapter = std::env::var("KOTLIN_PROBE_ADAPTER").expect("KOTLIN_PROBE_ADAPTER");
    let source = PathBuf::from(config.cwd.clone().unwrap()).join("src/main/kotlin/Main.kt");
    for run in 1..=10 {
        let (owner, events) = recording_owner("kotlin-probe");
        let manager = DebugManager::new(Arc::new(LanguageRegistry::from_configs(Vec::new())));
        let h = Harness { manager, owner, events, log: Arc::default() };
        h.manager.set_breakpoints(&h.owner.key, source.clone(), vec![bp(5)]).await.unwrap();
        let id = h.manager.start_with(config.clone(), h.owner.clone(), |_| Some(adapter.clone())).await.unwrap();
        let stopped = h.wait_event(|e| matches!(e, DebugEvent::Stopped { reason, .. } if reason == "breakpoint")).await;
        let DebugEvent::Stopped { thread_id, .. } = stopped else { unreachable!() };
        let frames = h.manager.stack_trace(id, thread_id).await.unwrap();
        assert_eq!(frames[0].line, 5);
        assert_eq!(frames[0].path.as_deref(), Some(source.as_path()));
        let scopes = h.manager.scopes(id, frames[0].id).await.unwrap();
        let mut variables = Vec::new();
        for scope in scopes {
            variables.extend(h.manager.variables(id, scope.variables_reference).await.unwrap());
        }
        assert!(variables.iter().any(|v| v.name == "i" && v.value == "0"));
        h.manager.step(id, thread_id, StepKind::Over).await.unwrap();
        h.wait_event(|e| matches!(e, DebugEvent::Stopped { reason, .. } if reason == "step")).await;
        let frames = h.manager.stack_trace(id, thread_id).await.unwrap();
        assert_eq!(frames[0].line, 4);
        h.manager.stop(id).await.unwrap();
        println!("Run {run}/10: breakpoint Main.kt:6, i=0, step Main.kt:5; stopped");
    }
}

#[tokio::test]
async fn stack_trace_leaves_out_a_frame_the_adapter_cannot_describe() {
    let h = harness(Script { failing_frame: Some(1), ..Script::default() });
    let id = h.start(config()).await.unwrap();
    let frames = h.manager.stack_trace(id, 1).await.unwrap();
    assert_eq!(frames.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["f0", "f2"]);
    h.manager.stop(id).await.unwrap();

    let h = harness(Script { failing_frame: Some(0), ..Script::default() });
    let id = h.start(config()).await.unwrap();
    let error = h.manager.stack_trace(id, 1).await.unwrap_err();
    assert!(error.message.contains("<generated>"), "{error:?}");
    h.manager.stop(id).await.unwrap();
}

#[cfg(windows)]
#[tokio::test]
async fn netcoredbg_windows_source_paths_round_trip() {
    let client = "D:/work/LoginController.cs";
    let native = r"D:\work\LoginController.cs";
    let h = harness(Script { source_path: Some(native.into()), ..Script::default() });
    let path = PathBuf::from(client);
    h.manager.set_breakpoints(&h.owner.key, path.clone(), vec![bp(25)]).await.unwrap();
    let mut cfg = config();
    cfg.adapter = "netcoredbg".into();
    let id = h.start(cfg).await.unwrap();
    assert_eq!(h.request("setBreakpoints")["arguments"]["source"]["path"], native);
    let frames = h.manager.stack_trace(id, 1).await.unwrap();
    assert_eq!(frames[0].path.as_deref(), Some(path.as_path()));
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn java_windows_source_paths_for_launch_and_attach() {
    for request in ["launch", "attach"] {
        for (client, native, returned) in [
            ("C:/work/Main.java", r"C:\work\Main.java", r"C:\work\Main.java"),
            ("C:/work/Main.java", r"C:\work\Main.java", "C:/work/Main.java"),
            (r"c:\work\Main.java", r"c:\work\Main.java", "c:/work/Main.java"),
            (r"D:/my project\Main.java", r"D:\my project\Main.java", r"D:\my project\Main.java"),
            ("//server/share/Main.java", r"\\server\share\Main.java", "//server/share/Main.java"),
            (r"\\server\share/Main.java", r"\\server\share\Main.java", "//server/share/Main.java"),
            ("/work/Main.java", "/work/Main.java", "/work/Main.java"),
        ] {
            let h = harness(Script { source_path: Some(returned.into()), ..Script::default() });
            let path = PathBuf::from(client);
            h.manager.set_breakpoints(&h.owner.key, path.clone(), vec![bp(4)]).await.unwrap();
            let mut cfg = config();
            cfg.adapter = "java-debug".into();
            cfg.request = request.into();
            let id = h.start(cfg).await.unwrap();
            assert_eq!(h.request("initialize")["arguments"]["pathFormat"], "path");
            assert_eq!(h.request("setBreakpoints")["arguments"]["source"]["path"], native);
            let commands = h.commands();
            assert!(
                commands.iter().position(|c| c == "setBreakpoints").unwrap()
                    < commands.iter().position(|c| c == "configurationDone").unwrap()
            );
            let frames = h.manager.stack_trace(id, 1).await.unwrap();
            assert_eq!(frames[0].path.as_deref(), Some(path.as_path()));
            h.wait_event(|e| {
                matches!(e, DebugEvent::BreakpointsChanged { path: p } if p.as_ref() == path.as_path())
                    && h.manager.breakpoint_states(&path)[0].message.as_deref() == Some("moved")
            })
            .await;
            assert_eq!(h.manager.breakpoint_states(&path)[0].message.as_deref(), Some("moved"));
            h.manager.stop(id).await.unwrap();
        }
    }
}

#[tokio::test]
async fn library_frame_follows_the_hit_breakpoint_and_steps_on_its_own_thread() {
    let frame = json!({"id": 10, "name": "OrderBook.place", "line": 14, "presentationHint": "subtle"});
    let h = harness(Script { library_frame: Some(frame), ..Script::default() });
    let file = PathBuf::from("/cache/java-analyzer/sources/src/1234567890abcdef/demo/OrderBook.java");
    h.manager.set_breakpoints(&h.owner.key, file.clone(), vec![bp(13)]).await.unwrap();
    let id = h.start(LaunchConfig { adapter: "java-analyzer".into(), ..config() }).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let frames = h.manager.stack_trace(id, 1).await.unwrap();
    assert_eq!(frames[0].path.as_deref(), Some(file.as_path()));
    assert_eq!(frames[0].line, 13);
    assert!(frames[1].path.as_deref().unwrap().ends_with("App.java"));
    assert!(h.manager.stack_trace(id, 2).await.unwrap()[0].path.is_none());
    h.manager.step(id, 1, StepKind::Over).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { reason, .. } if reason == "step")).await;
    assert_eq!(h.manager.stack_trace(id, 1).await.unwrap()[0].path.as_deref(), Some(file.as_path()));
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn library_frame_without_a_breakpoint_reads_the_referenced_source_once() {
    let frame = json!({"id": 10, "name": "OrderBook.place", "line": 14,
        "source": {"name": "OrderBook.java", "sourceReference": 7, "origin": "orders-sources.jar"}});
    let h = harness(Script { library_frame: Some(frame), ..Script::default() });
    let id = h.start(LaunchConfig { adapter: "java-analyzer".into(), ..config() }).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let frames = h.manager.stack_trace(id, 1).await.unwrap();
    let path = frames[0].path.as_deref().unwrap();
    assert!(path.ends_with("OrderBook.java"));
    assert_eq!(std::fs::read_to_string(path).unwrap(), "package demo; public class OrderBook {}");
    assert_eq!(h.manager.stack_trace(id, 1).await.unwrap()[0].path, frames[0].path);
    assert_eq!(requests(&h, "source").len(), 1);
    assert_eq!(h.request("source")["arguments"]["sourceReference"], 7);
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn java_stack_frames_without_breakpoints_normalize_windows_paths() {
    for (returned, expected) in [
        (r"C:\work\Other.java", "C:/work/Other.java"),
        (r"\\server\share\Other.java", "//server/share/Other.java"),
        ("C:/work/Other.java", "C:/work/Other.java"),
        ("/work/Other.java", "/work/Other.java"),
    ] {
        let h = harness(Script { source_path: Some(returned.into()), ..Script::default() });
        let mut cfg = config();
        cfg.adapter = "java-debug".into();
        let id = h.start(cfg).await.unwrap();
        let frames = h.manager.stack_trace(id, 1).await.unwrap();
        assert_eq!(frames[0].path.as_deref(), Some(PathBuf::from(expected).as_path()));
        h.manager.stop(id).await.unwrap();
    }
}

/// A built-in language definition (GDScript) shipped by a plugin
/// instead: its debugger starts the program approved for the plugin's
/// `process:godot` grant, and refuses once that file changed.
#[cfg(unix)]
#[tokio::test]
async fn a_plugin_language_runs_its_debug_adapter_from_the_approved_program() {
    use ide_language::ProgramPin;
    use ide_language::plugin_point::{PluginLanguages, parse_definition};
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("openidea-plugin-dap-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // Stands in for `godot --headless --editor …`.
    let program = dir.join("godot");
    std::fs::write(&program, "#!/bin/sh\nexec sleep 30\n").unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (editor, port) = reserved_port();
    let mut gdscript = parse_definition(include_str!("../../../languages/gdscript.toml")).unwrap();
    let debugger = gdscript.debugger.as_mut().unwrap();
    debugger.args.clear();
    debugger.connect = Some(format!("127.0.0.1:{port}"));

    // No built-in GDScript: it comes from the plugin.
    let registry = Arc::new(LanguageRegistry::from_configs(Vec::new()));
    let store = PluginLanguages::new();
    registry.attach_plugins(store.clone());
    let pin = ProgramPin::approve(&program).unwrap();
    store.set_process_policy(Arc::new(move |plugin, cap| {
        (plugin == "acme.godot" && cap.to_string() == "process:godot").then(|| pin.clone())
    }));
    let _language = store.add("acme.godot".into(), gdscript);

    let log: Log = Arc::default();
    fake_editor(editor, Duration::from_millis(300), log.clone());
    let (owner, _events) = recording_owner("main");
    let manager = DebugManager::new(registry.clone());
    let id = manager.start(godot_launch(&dir), owner).await.unwrap();
    assert!(log.lock().iter().any(|m| m["command"] == "launch"));
    manager.stop(id).await.unwrap();

    // Replaced after approval: refused before anything starts.
    std::fs::write(&program, "#!/bin/sh\nexec sleep 31\n").unwrap();
    let (owner, _events) = recording_owner("main");
    let err = manager.start(godot_launch(&dir), owner).await.unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::PermissionDenied, "{}", err.message);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn flutter_projects_are_found_from_the_program_or_the_working_directory() {
    let root = std::env::temp_dir().join(format!("openidea-flutter-{}", std::process::id()));
    let app = root.join("app");
    let tool = root.join("tool");
    std::fs::create_dir_all(app.join("lib")).unwrap();
    std::fs::create_dir_all(tool.join("bin")).unwrap();
    std::fs::write(app.join("pubspec.yaml"), "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n").unwrap();
    std::fs::write(tool.join("pubspec.yaml"), "name: tool\ndependencies:\n  args: ^2.0.0\n").unwrap();
    assert!(is_flutter_project(&app, None));
    assert!(is_flutter_project(&root, Some(&app.join("lib/main.dart"))));
    assert!(!is_flutter_project(&tool, Some(&tool.join("bin/main.dart"))));
    assert!(!is_flutter_project(&root, None));
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn the_flutter_device_follows_the_tool_arguments() {
    let mut arguments = json!({ "toolArgs": ["--flavor", "dev"] });
    add_flutter_device(&mut arguments, json!("macos"));
    assert_eq!(arguments["toolArgs"], json!(["--flavor", "dev", "-d", "macos"]));
    let mut arguments = json!({});
    add_flutter_device(&mut arguments, json!("chrome"));
    assert_eq!(arguments["toolArgs"], json!(["-d", "chrome"]));
}

#[test]
fn rdbg_runs_the_debuggee_after_its_options_with_the_configuration_environment() {
    let dir = tempfile::tempdir().unwrap();
    let rdbg = adapter::find_config(&LanguageRegistry::from_configs(Vec::new()), "rdbg").unwrap();
    let config = LaunchConfig {
        adapter: "rdbg".into(),
        program: Some("ruby".into()),
        args: ["-Ilib", "app with spaces.rb", "$(touch sentinel); literal"].map(String::from).to_vec(),
        env: BTreeMap::from([("RAILS_ENV".into(), "test".into())]),
        extra_json: None,
        ..config()
    };
    let mut spec = adapter::resolve(&rdbg, dir.path().into());
    rdbg_command_line(&mut spec, &config, dir.path()).unwrap();
    assert_eq!(spec.command, "rdbg");
    assert_eq!(
        spec.args,
        ["-O", "--port", "${port}", "-c", "--", "ruby", "-Ilib", "app with spaces.rb", "$(touch sentinel); literal"]
    );
    assert!(spec.env.contains(&("RAILS_ENV".into(), "test".into())));
}

#[test]
fn rdbg_runs_from_a_bundle_that_has_debug_and_refuses_one_without() {
    let dir = tempfile::tempdir().unwrap();
    let app = dir.path().join("app");
    std::fs::create_dir_all(app.join("lib")).unwrap();
    std::fs::write(app.join("Gemfile"), "source \"https://rubygems.org\"\n").unwrap();
    // A dependency of another gem is not a gem of the bundle.
    std::fs::write(app.join("Gemfile.lock"), "GEM\n  specs:\n    irb (1.14.0)\n      debug (>= 1)\n").unwrap();
    let rdbg = adapter::find_config(&LanguageRegistry::from_configs(Vec::new()), "rdbg").unwrap();
    let config = LaunchConfig {
        adapter: "rdbg".into(),
        program: Some("bundle".into()),
        args: ["exec", "rspec"].map(String::from).to_vec(),
        extra_json: None,
        ..config()
    };
    let mut spec = adapter::resolve(&rdbg, app.clone());
    let err = rdbg_command_line(&mut spec, &config, &app).unwrap_err();
    assert!(err.message.contains("gem \"debug\""), "{}", err.message);

    std::fs::write(app.join("Gemfile.lock"), "GEM\n  specs:\n    debug (1.9.2)\n      irb (~> 1.10)\n").unwrap();
    // From a subdirectory too: Bundler finds the Gemfile above it.
    for cwd in [app.clone(), app.join("lib")] {
        let mut spec = adapter::resolve(&rdbg, cwd.clone());
        rdbg_command_line(&mut spec, &config, &cwd).unwrap();
        assert_eq!(spec.command, "bundle");
        assert_eq!(spec.args, ["exec", "rdbg", "-O", "--port", "${port}", "-c", "--", "bundle", "exec", "rspec"]);
    }
}

#[test]
fn rdbg_commands_without_arguments_are_ruby_entry_points_not_shell_text() {
    let dir = tempfile::tempdir().unwrap();
    let rdbg = adapter::find_config(&LanguageRegistry::from_configs(Vec::new()), "rdbg").unwrap();
    for program in ["rspec", "/app with spaces/bin/rake", "$(touch sentinel); literal"] {
        let config =
            LaunchConfig { adapter: "rdbg".into(), program: Some(program.into()), args: Vec::new(), ..config() };
        let mut spec = adapter::resolve(&rdbg, dir.path().into());
        rdbg_command_line(&mut spec, &config, dir.path()).unwrap();
        assert_eq!(&spec.args[4..], ["--", "ruby", "-S", "--", program]);
    }
}

#[test]
fn rdbg_remote_attach_does_not_check_the_local_bundle_or_append_a_program() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("Gemfile"), "").unwrap();
    let rdbg = adapter::find_config(&LanguageRegistry::from_configs(Vec::new()), "rdbg").unwrap();
    let config = LaunchConfig { adapter: "rdbg".into(), request: "attach".into(), ..config() };
    let mut spec = adapter::resolve(&rdbg, dir.path().into());
    let args = spec.args.clone();
    rdbg_command_line(&mut spec, &config, dir.path()).unwrap();
    assert_eq!(spec.command, "rdbg");
    assert_eq!(spec.args, args);
}

#[test]
fn bundler_prefers_gems_rb_when_both_gemfiles_exist() {
    let dir = tempfile::tempdir().unwrap();
    for name in ["Gemfile", "gems.rb"] {
        std::fs::write(dir.path().join(name), "").unwrap();
    }
    assert_eq!(bundler_gemfile(dir.path(), &BTreeMap::new()), Some(dir.path().join("gems.rb")));
}

#[test]
fn bundler_gemfile_and_lockfile_follow_bundle_gemfile_and_gems_rb() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::create_dir_all(root.join("gems")).unwrap();
    let none = BTreeMap::new();
    assert_eq!(bundler_gemfile(root, &none), None);
    std::fs::write(root.join("gems/gems.rb"), "").unwrap();
    std::fs::write(root.join("gems/gems.locked"), "GEM\n  specs:\n    debug (1.9.2)\n").unwrap();
    let gems_rb = bundler_gemfile(&root.join("gems"), &none).unwrap();
    assert_eq!(gems_rb, root.join("gems/gems.rb"));
    assert!(bundles_debug(&gems_rb));
    let env = BTreeMap::from([("BUNDLE_GEMFILE".into(), "gems/gems.rb".into())]);
    assert_eq!(bundler_gemfile(root, &env), Some(gems_rb));
}

#[cfg(unix)]
#[tokio::test]
async fn stop_waits_for_the_launched_program_to_exit() {
    // The adapter answers `disconnect` at once; the program it started is still alive and
    // holds its port for a while. Stop must not report the session as over before it exits.
    // Reaped by a waiting thread: a zombie still "exists" for `kill(pid, 0)`, unlike the
    // program an adapter starts and reaps.
    // Ignores SIGTERM: Stop must wait for the program, not assume the signal ended it.
    let mut child = std::process::Command::new("python3")
        .args(["-c", "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(1)"])
        .spawn()
        .unwrap();
    let pid = child.id();
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    let h = harness(Script { debuggee_pid: Some(pid), ..Default::default() });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Initialized)).await;
    for _ in 0..100 {
        if h.manager.session(id).map(|s| s.debuggee_pid.load(Ordering::Acquire)).ok() == Some(i64::from(pid)) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await; // let the program install its trap
    let started = Instant::now();
    h.manager.stop(id).await.unwrap();
    let elapsed = started.elapsed();
    assert!(elapsed >= Duration::from_millis(800), "stop returned after {elapsed:?}, before the program exited");
    assert!(elapsed < Duration::from_secs(5), "stop waited {elapsed:?} for a program that ended after a second");
    h.wait_event(|e| matches!(e, DebugEvent::Terminated)).await;
}

/// Delve and other adapters without `terminate`: a program stopped at a breakpoint cannot
/// handle the SIGTERM Stop sends, so Stop has the adapter end it instead of waiting out the grace period.
#[cfg(unix)]
#[tokio::test]
async fn stop_kills_a_program_suspended_at_a_breakpoint_at_once() {
    let mut child = std::process::Command::new("python3")
        .args(["-c", "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(30)"])
        .spawn()
        .unwrap();
    let pid = child.id();
    let exited = Arc::new(AtomicBool::new(false));
    {
        let exited = exited.clone();
        std::thread::spawn(move || {
            let _ = child.wait();
            exited.store(true, Ordering::Release);
        });
    }
    let h = harness(Script { debuggee_pid: Some(pid), supports_terminate: false, ..Default::default() });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let session = h.manager.session(id).unwrap();
    while session.debuggee_pid.load(Ordering::Acquire) != i64::from(pid) {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await; // let the program install its trap
    let started = Instant::now();
    h.manager.stop(id).await.unwrap();
    let elapsed = started.elapsed();
    assert!(elapsed < Duration::from_secs(3), "stop waited {elapsed:?} for a suspended program");
    assert_eq!(h.request("disconnect")["arguments"]["terminateDebuggee"], true);
    let deadline = Instant::now() + Duration::from_secs(2);
    while !exited.load(Ordering::Acquire) {
        assert!(Instant::now() < deadline, "the suspended program was left running");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn core_dump_config() -> LaunchConfig {
    LaunchConfig {
        adapter: "delve".into(),
        program: Some("/p/app".into()),
        env: BTreeMap::new(),
        extra_json: Some(r#"{"mode": "core", "coreFilePath": "/p/core"}"#.into()),
        ..config()
    }
}

/// Delve reports the pid of the crashed program, which another process has here by now.
#[cfg(unix)]
#[tokio::test]
async fn stopping_a_core_dump_leaves_the_process_with_its_pid_alone() {
    let mut other = std::process::Command::new("sleep").arg("30").spawn().unwrap();
    let h = harness(Script { debuggee_pid: Some(other.id()), supports_terminate: false, ..Default::default() });
    let id = h.start(core_dump_config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    assert_eq!(h.manager.debuggee_pid(id).unwrap(), None);
    h.manager.stop(id).await.unwrap();
    assert_eq!(h.request("disconnect")["arguments"]["terminateDebuggee"], false);
    tokio::time::sleep(Duration::from_millis(200)).await; // a signalled process takes a moment to end
    let alive = other.try_wait().unwrap().is_none();
    let _ = other.kill();
    let _ = other.wait();
    assert!(alive, "Stop killed an unrelated process");
}

#[tokio::test]
async fn a_core_dump_stops_as_one() {
    let h = harness(Script { supports_terminate: false, ..Default::default() });
    let id = h.start(core_dump_config()).await.unwrap();
    h.wait_event(
        |e| matches!(e, DebugEvent::Stopped { reason, description: None, thread_id: 1, .. } if reason == "core dump"),
    )
    .await;
    let launch = h.request("launch");
    assert_eq!(launch["arguments"]["mode"], "core");
    assert_eq!(launch["arguments"]["coreFilePath"], "/p/core");
    assert!(h.manager.capabilities(id).unwrap().core_dump);

    // Other Delve sessions keep the reason they report.
    let h = harness(Script::default());
    let exec = LaunchConfig { extra_json: Some(r#"{"mode": "exec"}"#.into()), ..core_dump_config() };
    let id = h.start(exec).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { reason, .. } if reason == "breakpoint")).await;
    assert!(!h.manager.capabilities(id).unwrap().core_dump);
}

#[tokio::test]
async fn a_core_dump_leaves_breakpoints_to_the_sessions_that_run() {
    let h = harness(Script { supports_terminate: false, ..Default::default() });
    let path = PathBuf::from("/p/main.go");
    h.manager.set_breakpoints("main", path.clone(), vec![bp(3)]).await.unwrap();
    let id = h.start(core_dump_config()).await.unwrap();
    let caps = h.manager.capabilities(id).unwrap();
    assert!(!caps.function_breakpoints && !caps.data_breakpoints && !caps.set_value);
    h.manager.set_breakpoints("main", path.clone(), vec![bp(3), bp(5)]).await.unwrap();
    assert!(!h.commands().iter().any(|c| c == "setBreakpoints" || c == "setExceptionBreakpoints"));
    assert!(h.manager.breakpoint_states(&path).iter().all(|s| !s.verified && s.message.is_none()));

    // The core dump is the window's first session, yet the next one decides what the gutter shows.
    let exec = LaunchConfig { extra_json: Some(r#"{"mode": "exec"}"#.into()), ..core_dump_config() };
    h.start(exec).await.unwrap();
    // The fake adapter moves the first one on its own.
    assert!(h.manager.breakpoint_states(&path)[1].verified);
    let states = h.manager.set_breakpoints("main", path.clone(), vec![bp(7)]).await.unwrap();
    assert!(states[0].verified);
}

#[test]
fn core_dump_frames_say_what_is_missing_and_what_is_the_runtimes() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let mine = file.path().to_string_lossy();
    let frame =
        |name: &str, path: &str| frame_from(&json!({"id": 1, "name": name, "line": 1, "source": {"path": path}}));
    // Built in place, and with `-trimpath`.
    for go_src in ["/opt/go/src/", ""] {
        let mut frames = vec![
            frame("runtime.raise", &format!("{go_src}runtime/sys_linux_arm64.s")),
            frame("maps.fatal", &format!("{go_src}runtime/panic.go")),
            frame("maps.(*Map).Delete", &format!("{go_src}internal/runtime/maps/map.go")),
            frame("runtime.serve", "/app/src/runtime/serve.go"),
            frame("main.main", &mine),
            frame_from(&json!({"id": 1, "name": "main.asm", "line": 0})),
        ];
        annotate_core_dump_frames(&mut frames);
        let hints: Vec<_> = frames.iter().map(|f| f.presentation_hint.as_deref()).collect();
        assert_eq!(hints, [Some("subtle"), Some("subtle"), Some("subtle"), None, None, None]);
        let missing: Vec<_> = frames.iter().map(|f| f.missing_source.as_deref()).collect();
        assert_eq!(missing, [Some("file"), Some("file"), Some("file"), Some("file"), None, None]);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn a_second_stop_kills_the_program_instead_of_waiting() {
    let mut child = std::process::Command::new("python3")
        .args(["-c", "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(30)"])
        .spawn()
        .unwrap();
    let pid = child.id();
    let exited = Arc::new(AtomicBool::new(false));
    {
        let exited = exited.clone();
        std::thread::spawn(move || {
            let _ = child.wait();
            exited.store(true, Ordering::Release);
        });
    }
    let h = harness(Script { debuggee_pid: Some(pid), ..Default::default() });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Initialized)).await;
    for _ in 0..100 {
        if h.manager.session(id).map(|s| s.debuggee_pid.load(Ordering::Acquire)).ok() == Some(i64::from(pid)) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(400)).await;
    let first = tokio::spawn({
        let manager = h.manager.clone();
        async move { manager.stop(id).await }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!exited.load(Ordering::Acquire), "the program is still alive while the first Stop waits");
    let started = Instant::now();
    h.manager.stop(id).await.unwrap();
    let first_result = tokio::time::timeout(Duration::from_secs(5), first).await.expect("the first Stop returns");
    first_result.unwrap().unwrap();
    assert!(started.elapsed() < Duration::from_secs(2), "a second Stop does not wait out the program");
    for _ in 0..100 {
        if exited.load(Ordering::Acquire) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(exited.load(Ordering::Acquire), "the second Stop killed the program");
}

#[cfg(unix)]
#[tokio::test]
async fn stop_reports_the_signal_as_the_exit_when_the_adapter_sends_no_exited() {
    let mut child = std::process::Command::new("python3").args(["-c", "import time; time.sleep(30)"]).spawn().unwrap();
    let pid = child.id();
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    let h = harness(Script {
        debuggee_pid: Some(pid),
        supports_terminate: false,
        continued_after_stop: true,
        terminated_when_debuggee_exits: true,
        ..Default::default()
    });
    let id = h.start(config()).await.unwrap();
    let session = h.manager.session(id).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while session.debuggee_pid.load(Ordering::Acquire) != i64::from(pid) || session.suspended.get() {
        assert!(Instant::now() < deadline, "the program never reached the running state");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    h.manager.stop(id).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Exited { code: 143, signal: Some(15) })).await;
    h.wait_event(|e| matches!(e, DebugEvent::Terminated)).await;
    let events = h.events.lock();
    let debug: Vec<&DebugEvent> = events
        .iter()
        .filter_map(|e| match e {
            IdeEvent::Debug { event, .. } => Some(event),
            _ => None,
        })
        .collect();
    let exited = debug.iter().position(|e| matches!(e, DebugEvent::Exited { code: 143, signal: Some(15) })).unwrap();
    let terminated = debug.iter().position(|e| matches!(e, DebugEvent::Terminated)).unwrap();
    assert!(exited < terminated, "exited must come before terminated: {debug:?}");
    assert_eq!(debug.iter().filter(|e| matches!(e, DebugEvent::Exited { .. })).count(), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn stop_waits_for_the_program_when_the_adapter_uses_javas_processid_event() {
    // Ignores SIGTERM: Stop must wait for the program, not assume the signal ended it.
    let mut child = std::process::Command::new("python3")
        .args(["-c", "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(1)"])
        .spawn()
        .unwrap();
    let pid = child.id();
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    let h = harness(Script { debuggee_pid: Some(pid), java_process_id: true, ..Default::default() });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Initialized)).await;
    for _ in 0..100 {
        if h.manager.session(id).map(|s| s.debuggee_pid.load(Ordering::Acquire)).ok() == Some(i64::from(pid)) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    let started = Instant::now();
    h.manager.stop(id).await.unwrap();
    assert!(
        started.elapsed() >= Duration::from_millis(800),
        "stop returned after {:?}, before the program exited",
        started.elapsed()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn output_keeps_arriving_while_a_stopped_program_is_exiting() {
    // Ignores SIGTERM: Stop must wait for the program, not assume the signal ended it.
    let mut child = std::process::Command::new("python3")
        .args(["-c", "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(1)"])
        .spawn()
        .unwrap();
    let pid = child.id();
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    let h = harness(Script { debuggee_pid: Some(pid), output_after_terminate: true, ..Default::default() });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Initialized)).await;
    for _ in 0..100 {
        if h.manager.session(id).map(|s| s.debuggee_pid.load(Ordering::Acquire)).ok() == Some(i64::from(pid)) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let started = Instant::now();
    let stop = tokio::spawn({
        let manager = h.manager.clone();
        async move { manager.stop(id).await }
    });
    // The last line must reach the console while Stop still waits for the program.
    h.wait_event(|e| matches!(e, DebugEvent::Output { output, .. } if output == "late\n")).await;
    assert!(started.elapsed() < Duration::from_millis(800), "output arrived only after the program was gone");
    stop.await.unwrap().unwrap();
}

#[tokio::test]
async fn closing_a_project_stops_the_debug_sessions_it_started() {
    let h = harness(Script::default());
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Initialized)).await;
    // The session's cwd is /p, whatever key it was started under.
    h.manager.stop_under(Path::new("/p")).await;
    h.wait_event(|e| matches!(e, DebugEvent::Terminated)).await;
    assert!(h.manager.sessions(None).is_empty(), "session {id:?} is gone");
}

#[cfg(unix)]
#[tokio::test]
async fn stop_kills_the_program_started_by_the_reported_launcher() {
    use std::io::BufRead;
    // java-debug reports the launcher shell; the JVM is its child. Stopping only the reported
    // pid orphans the program, which keeps running (and keeps its ports).
    let mut launcher = std::process::Command::new("sh")
        .args(["-c", "python3 -c 'import time; time.sleep(30)' & echo $!; wait"])
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let launcher_pid = launcher.id();
    let mut line = String::new();
    std::io::BufReader::new(launcher.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let program: i32 = line.trim().parse().expect("child pid");
    // Reap the launcher: a zombie still "exists" for `kill(pid, 0)`, unlike the shell jdtls reaps.
    std::thread::spawn(move || {
        let _ = launcher.wait();
    });

    let h = harness(Script {
        debuggee_pid: Some(launcher_pid),
        supports_terminate: false, // java-debug does not advertise it
        ..Default::default()
    });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Initialized)).await;
    for _ in 0..100 {
        if h.manager.session(id).map(|s| s.debuggee_pid.load(Ordering::Acquire)).ok() == Some(i64::from(launcher_pid)) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    h.manager.stop(id).await.unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while unsafe { libc::kill(program, 0) } == 0 {
        assert!(Instant::now() < deadline, "the program the launcher started survived stop");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[test]
fn delve_leftovers_are_removed_without_touching_other_files() {
    let dir = std::env::temp_dir().join(format!("openidea-delve-bin-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for name in ["__debug_bin", "__debug_bin833767175", "__debug_bin.exe", "__debug_bin.exe3323301925"] {
        std::fs::write(dir.join(name), b"bin").unwrap();
    }
    // Lookalikes that are not Delve's own binaries stay: sources, a future
    // in-progress build, and a directory that happens to share the name.
    for name in ["__debug_bin.go", "__debug_bin.go.exe", "__debug_bin12.go", "main.go"] {
        std::fs::write(dir.join(name), b"keep").unwrap();
    }
    std::fs::create_dir(dir.join("__debug_bin.dir")).unwrap();
    remove_delve_binaries(&dir);
    for name in ["__debug_bin", "__debug_bin833767175", "__debug_bin.exe", "__debug_bin.exe3323301925"] {
        assert!(!dir.join(name).exists(), "{name} should be gone");
    }
    for name in ["__debug_bin.go", "__debug_bin.go.exe", "__debug_bin12.go", "main.go", "__debug_bin.dir"] {
        assert!(dir.join(name).exists(), "{name} should stay");
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

fn is_suspended(h: &Harness, id: DebugSessionId) -> bool {
    h.manager.session(id).unwrap().suspended.get()
}

#[tokio::test]
async fn stopped_event_marks_session_suspended() {
    let h = harness(Script::default());
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    assert!(is_suspended(&h, id));
}

#[tokio::test]
async fn resume_clears_suspended_without_continued_event() {
    let h = harness(Script::default());
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    // The fake adapter ends the session after `continue`, so keep the session alive here.
    let session = h.manager.session(id).unwrap();
    assert!(session.suspended.get());
    h.manager.resume(id, 1).await.unwrap();
    assert!(!session.suspended.get());
}

/// After the fake adapter's stop of every thread ends, threads 7 then 8 stop alone, as a
/// breakpoint does on fwcd and java-debug (`SUSPEND_EVENT_THREAD`).
async fn threads_stopped(script: Script) -> (Harness, Arc<Session>, DebugSessionId) {
    let h = harness(script);
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let session = h.manager.session(id).unwrap();
    session.suspended.continued(Some(1), true);
    session.suspended.stopped(Some(7), false);
    session.suspended.stopped(Some(8), false);
    (h, session, id)
}

#[tokio::test]
async fn resume_of_one_thread_keeps_the_others_suspended() {
    let only_it = Script { continue_reply: Some(json!({"allThreadsContinued": false})), ..Script::default() };
    let (h, session, id) = threads_stopped(only_it).await;
    h.manager.resume(id, 7).await.unwrap();
    assert!(session.suspended.get());
    h.manager.resume(id, 8).await.unwrap();
    assert!(!session.suspended.get());
}

#[tokio::test]
async fn resume_reply_without_the_flag_continues_every_thread() {
    let (h, session, id) = threads_stopped(Script { continue_reply: Some(json!({})), ..Script::default() }).await;
    h.manager.resume(id, 7).await.unwrap();
    assert!(!session.suspended.get());
}

#[tokio::test]
async fn step_of_one_thread_keeps_the_others_suspended() {
    let (h, session, id) = threads_stopped(Script::default()).await;
    let ticket = session.suspended.ticket();
    h.manager.step(id, 8, StepKind::Into).await.unwrap();
    assert!(session.suspended.get());
    // Thread 8 was the latest stop: what was read on it is stale.
    assert_eq!(session.suspended.ticket(), ticket + 1);
    h.manager.step_in_target(id, 7, 1).await.unwrap();
    assert!(!session.suspended.get());
    // The UI stays on a thread that is still stopped only when told the step ran one thread.
    for thread in [7, 8] {
        let continued =
            h.wait_event(|e| matches!(e, DebugEvent::Continued { thread_id, .. } if *thread_id == thread)).await;
        assert!(matches!(continued, DebugEvent::Continued { all_threads_continued: false, .. }), "{continued:?}");
    }
}

/// When an adapter emits the next `stopped` event before replying to `next` / `stepIn` / `stepOut`
/// / `continue` (as php-debug / Xdebug can on fast steps), no trailing synthetic `continued` may
/// overwrite the new stop.
#[tokio::test]
async fn stop_before_reply_does_not_emit_trailing_continued() {
    let h = harness(Script { stop_before_reply: true, ..Script::default() });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let session = h.manager.session(id).unwrap();

    let run_events = |from: usize| {
        h.events
            .lock()
            .iter()
            .skip(from)
            .filter_map(|e| match e {
                IdeEvent::Debug { event: DebugEvent::Stopped { reason, .. }, .. } => Some(format!("stopped:{reason}")),
                IdeEvent::Debug { event: DebugEvent::Continued { .. }, .. } => Some("continued".into()),
                _ => None,
            })
            .collect::<Vec<_>>()
    };

    for (label, expected) in [
        ("over", "stopped:step"),
        ("into", "stopped:step"),
        ("out", "stopped:step"),
        ("target", "stopped:step"),
        ("resume", "stopped:breakpoint"),
    ] {
        let before = h.events.lock().len();
        match label {
            "over" => h.manager.step(id, 1, StepKind::Over).await.unwrap(),
            "into" => h.manager.step(id, 1, StepKind::Into).await.unwrap(),
            "out" => h.manager.step(id, 1, StepKind::Out).await.unwrap(),
            "target" => h.manager.step_in_target(id, 1, 1).await.unwrap(),
            "resume" => h.manager.resume(id, 1).await.unwrap(),
            _ => unreachable!(),
        }
        assert!(session.suspended.get(), "{label}: session must remain suspended");
        assert_eq!(run_events(before), [expected], "{label}: must not emit continued after stopped");
    }
}

#[tokio::test]
async fn continued_event_before_reply_does_not_emit_duplicate_continued() {
    for is_resume in [false, true] {
        let h = harness(Script { continued_before_reply: true, ..Script::default() });
        let id = h.start(config()).await.unwrap();
        h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;

        let before = h.events.lock().len();
        if is_resume {
            h.manager.resume(id, 1).await.unwrap();
        } else {
            h.manager.step(id, 1, StepKind::Over).await.unwrap();
        }
        let continued = h
            .events
            .lock()
            .iter()
            .skip(before)
            .filter(|e| matches!(e, IdeEvent::Debug { event: DebugEvent::Continued { .. }, .. }))
            .count();
        assert_eq!(continued, 1, "is_resume={is_resume}: adapter continued event already reported it");
    }
}

#[tokio::test]
async fn lazy_variables_are_resolved_when_the_adapter_declares_them_safe() {
    let h = harness(Script::default());
    let id = h.start(java_config("launch")).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let vars = h.manager.variables(id, 200).await.unwrap();
    let order = &vars[0];
    assert_eq!(
        (order.name.as_str(), order.value.as_str(), order.type_name.as_deref()),
        ("order", "Order@7 \"Order(1)\"", Some("Order"))
    );
    assert_eq!((order.variables_reference, order.lazy), (202, false));
    assert_eq!(order.evaluate_name.as_deref(), Some("order"));
    assert_eq!((vars[1].name.as_str(), vars[1].lazy), ("n", false));
}

#[tokio::test]
async fn lazy_variables_stay_lazy_for_other_adapters() {
    let h = harness(Script::default());
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let vars = h.manager.variables(id, 200).await.unwrap();
    assert_eq!((vars[0].value.as_str(), vars[0].variables_reference, vars[0].lazy), ("Order@7", 201, true));
    assert_eq!(requests(&h, "variables").len(), 1, "nothing is computed until asked for");

    let order = h.manager.resolve_variable(id, vars[0].clone()).await.unwrap();
    assert_eq!((order.name.as_str(), order.value.as_str()), ("order", "Order@7 \"Order(1)\""));
    assert_eq!((order.variables_reference, order.lazy), (202, false));
    let n = h.manager.resolve_variable(id, vars[1].clone()).await.unwrap();
    assert_eq!((n.value.as_str(), requests(&h, "variables").len()), ("2", 2), "only lazy values are computed");
}

#[test]
fn java_debug_declares_its_lazy_variables_safe_to_resolve() {
    let languages = LanguageRegistry::load(None).unwrap();
    for registry in [&languages, &LanguageRegistry::from_configs(Vec::new())] {
        assert!(adapter::find_config(registry, "java-debug").unwrap().resolve_lazy_variables);
        assert!(!adapter::find_config(registry, "js-debug").unwrap().resolve_lazy_variables);
    }
}

#[tokio::test]
async fn continued_event_clears_suspended() {
    let h = harness(Script { continued_after_stop: true, ..Script::default() });
    let id = h.start(config()).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Continued { .. })).await;
    assert!(!is_suspended(&h, id));
}

fn java_config(request: &str) -> LaunchConfig {
    LaunchConfig { adapter: "java-debug".into(), request: request.into(), extra_json: None, ..config() }
}

fn remote_attach(adapter: &str, project: &std::path::Path) -> LaunchConfig {
    LaunchConfig {
        adapter: adapter.into(),
        cwd: Some(project.to_owned().into()),
        extra_json: Some(json!({"projectRoot": project, "hostName": "10.0.0.5", "port": 5005}).to_string()),
        ..java_config("attach")
    }
}

#[tokio::test]
async fn attach_session_reports_capability() {
    let h = harness(Script::default());
    let project = tempfile::tempdir().unwrap();
    for adapter in ["java-debug", kotlin::ADAPTER] {
        let id = h.start(remote_attach(adapter, project.path())).await.unwrap();
        let caps = h.manager.capabilities(id).unwrap();
        assert!(caps.jvm_memory, "{adapter}");
        assert_eq!(caps.jvm_heap, caps.jvm_memory, "{adapter}");
    }

    let id = h.start(config()).await.unwrap();
    let caps = h.manager.capabilities(id).unwrap();
    assert!(!caps.jvm_memory);
    assert_eq!(caps.jvm_heap, caps.jvm_memory);
    assert_eq!(
        h.manager.jvm_memory_classes(id).await.unwrap(),
        JvmMemoryResult::Unavailable { reason: JvmMemoryUnavailable::NoJvmProcess, can_count_when_paused: false }
    );
}

#[cfg(unix)]
#[tokio::test]
async fn ended_attach_session_without_pid_reports_program_exited() {
    let h = harness(Script::default());
    let project = tempfile::tempdir().unwrap();
    let id = h.start(remote_attach("java-debug", project.path())).await.unwrap();
    h.manager.session(id).unwrap().terminated.store(true, Ordering::Release);
    assert_eq!(
        h.manager.jvm_memory_classes(id).await.unwrap(),
        JvmMemoryResult::Unavailable { reason: JvmMemoryUnavailable::ProgramExited, can_count_when_paused: false }
    );
}

#[cfg(unix)]
#[tokio::test]
async fn listen_mode_attach_is_not_scanned() {
    let h = harness(Script::default());
    let scans = Arc::new(Mutex::new(Vec::new()));
    let counted = scans.clone();
    h.manager.set_jvm_finder(Arc::new(move |port, _| {
        counted.lock().push(port);
        None
    }));
    let (_jvm, relay) = jdwp::tests::connected_jvm().await;
    let mut cfg = java_config("attach");
    cfg.extra_json = Some(json!({"hostName": "127.0.0.1", "port": relay}).to_string());
    let id = h.start(cfg).await.unwrap();
    assert_eq!(
        h.manager.jvm_memory_classes(id).await.unwrap(),
        JvmMemoryResult::Unavailable {
            reason: JvmMemoryUnavailable::ListenModeNotSupported,
            can_count_when_paused: false
        }
    );
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(scans.lock().is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn remote_host_is_not_scanned() {
    let h = harness(Script::default());
    let project = tempfile::tempdir().unwrap();
    let id = h.start(remote_attach("java-debug", project.path())).await.unwrap();
    let session = h.manager.session(id).unwrap();
    assert_eq!(session.jdwp_port.get(), None);
    assert_eq!(
        h.manager.jvm_memory_classes(id).await.unwrap(),
        JvmMemoryResult::Unavailable {
            reason: JvmMemoryUnavailable::AttachedJvmNotFound,
            can_count_when_paused: false
        }
    );
    assert_eq!(session.jvm_pid.load(Ordering::Acquire), 0);
}

/// The Memory view asks as soon as the session appears, while its JVM is still being looked up:
/// answering then would claim there is no JVM to ask.
#[cfg(unix)]
#[tokio::test]
async fn memory_asked_while_an_attach_connects_waits_for_its_jvm() {
    let h = harness(Script { delay_initialize: Some(Duration::from_millis(300)), ..Script::default() });
    let project = tempfile::tempdir().unwrap();
    let (manager, owner) = (h.manager.clone(), h.owner.clone());
    let config = remote_attach("java-debug", project.path());
    let start = tokio::spawn(async move { manager.start(config, owner).await });
    h.wait_event(|e| matches!(e, DebugEvent::Started { .. })).await;
    let id = DebugSessionId(*event_sessions(&h.events).first().unwrap());
    let session = h.manager.session(id).unwrap();
    assert!(session.attach_target.get().is_none(), "asked too late to cover the connecting session");

    h.manager.jvm_memory_classes(id).await.unwrap();
    assert!(session.attach_target.get().is_some(), "answered before the attach was looked at");
    start.await.unwrap().unwrap();
}

/// A JVM clears its JDWP listener address once a debugger connects, so only a scan made before
/// the `attach` request can tell it by its port.
#[cfg(unix)]
#[tokio::test]
async fn local_attach_finds_its_jvm_before_the_debugger_connects() {
    let h = harness(Script::default());
    let log = h.log.clone();
    h.manager.set_jvm_finder(Arc::new(move |port, _| {
        std::thread::sleep(Duration::from_millis(50));
        let attached = log.lock().iter().any(|m| m["command"] == "attach");
        (port == 5005 && !attached).then_some(4242)
    }));
    let mut cfg = java_config("attach");
    cfg.extra_json = Some(json!({"hostName": "127.0.0.1", "port": 5005}).to_string());
    let id = h.start(cfg).await.unwrap();
    let session = h.manager.session(id).unwrap();
    assert_eq!(session.jvm_pid.load(Ordering::Acquire), 4242);
}

/// Gradle bootRun Debug: the JVM has no attach listener, so the session never learns its pid. The
/// run's dump still goes through the session and, the program being stopped, signals nothing.
#[cfg(unix)]
#[tokio::test]
async fn a_run_dump_goes_through_the_session_attached_to_the_run() {
    let h = harness(Script::default());
    let project = tempfile::tempdir().unwrap();
    let mut cfg = remote_attach("java-debug", project.path());
    let mut extra: Value = serde_json::from_str(cfg.extra_json.as_deref().unwrap()).unwrap();
    extra[RUN_LINK] = json!(7);
    cfg.extra_json = Some(extra.to_string());
    let id = h.start(cfg).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    assert!(h.request("attach")["arguments"].get(RUN_LINK).is_none(), "IDE-side only");
    let session = h.manager.session(id).unwrap();
    assert_eq!((session.run, session.jvm_pid.load(Ordering::Acquire)), (Some(RunId(7)), 0));

    // `sleep` stands in for the JVM: a SIGQUIT would end it.
    let mut jvm = std::process::Command::new("sleep").arg("30").spawn().unwrap();
    let pid = jvm.id();
    assert_eq!(h.manager.jvm_session_of(RunId(7), pid).map(|s| s.id), Some(id));
    assert!(h.manager.jvm_session_of(RunId(8), pid).is_none());
    let dump = h.manager.debugged_jvm_thread_dump(RunId(7), pid, None).await.unwrap().unwrap();
    let alive = jvm.try_wait().unwrap().is_none();
    let _ = jvm.kill();
    let _ = jvm.wait();
    assert_eq!(
        dump,
        JvmThreadsResult::Unavailable {
            reason: JvmThreadsUnavailable::Jvm { reason: JvmMemoryUnavailable::ListenerNotRunning }
        }
    );
    assert!(alive, "the stopped JVM was signalled");
}

/// A run's Dump Threads reaches the session attached to the run's JVM, not the plain run path.
#[cfg(unix)]
#[tokio::test]
async fn a_run_jvm_is_found_by_the_session_attached_to_it() {
    let h = harness(Script::default());
    h.manager.set_jvm_finder(Arc::new(|port, _| (port == 5005).then_some(4242)));
    let mut cfg = java_config("attach");
    cfg.extra_json = Some(json!({"hostName": "127.0.0.1", "port": 5005}).to_string());
    let id = h.start(cfg).await.unwrap();
    assert_eq!(h.manager.jvm_session_of(RunId(1), 4242).map(|s| s.id), Some(id));
    assert!(h.manager.jvm_session_of(RunId(1), 4243).is_none());
    assert!(h.manager.debugged_jvm_thread_dump(RunId(1), 4243, None).await.is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn local_attach_remembers_its_jdwp_port() {
    let h = harness(Script::default());
    let ports = Arc::new(Mutex::new(Vec::new()));
    let asked = ports.clone();
    h.manager.set_jvm_finder(Arc::new(move |port, _| {
        asked.lock().push(port);
        Some(4242)
    }));
    let mut cfg = java_config("attach");
    cfg.extra_json = Some(json!({"hostName": "localhost", "port": "5005"}).to_string());
    let id = h.start(cfg).await.unwrap();
    let session = h.manager.session(id).unwrap();
    assert_eq!(session.jdwp_port.get(), Some(&5005));
    assert_eq!(h.request("attach")["arguments"]["port"], "5005");
    for _ in 0..200 {
        if session.jvm_pid.load(Ordering::Acquire) != 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(session.jvm_pid.load(Ordering::Acquire), 4242);
    assert_eq!(ports.lock().first(), Some(&5005));
}

/// A fake `find_jvm_by_jdwp_port` for the JVM 4242, recording whether each scan ran while
/// suspended. A JVM not `safe_while_suspended` (JDK below 17) is skipped by a suspended scan.
#[cfg(unix)]
fn counting_find(
    safe_while_suspended: bool,
) -> (Arc<Mutex<Vec<bool>>>, impl Fn(bool) -> Option<u32> + Clone + Send + 'static) {
    let scans = Arc::new(Mutex::new(Vec::new()));
    let counted = scans.clone();
    (scans, move |suspended| {
        counted.lock().push(suspended);
        (!suspended || safe_while_suspended).then_some(4242)
    })
}

#[cfg(unix)]
async fn suspended_remote_attach(h: &Harness) -> Arc<Session> {
    let project = tempfile::tempdir().unwrap();
    let id = h.start(remote_attach("java-debug", project.path())).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let session = h.manager.session(id).unwrap();
    assert!(session.suspended.get());
    session
}

#[cfg(unix)]
#[tokio::test]
async fn background_scan_skips_an_old_jdk_while_suspended() {
    let h = harness(Script::default());
    let session = suspended_remote_attach(&h).await;
    let (scans, find) = counting_find(false);
    let task =
        jvm_memory::watch_for_attached_jvm(&session, 5005, find, Duration::from_millis(5), Duration::from_secs(5));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!scans.lock().is_empty() && scans.lock().iter().all(|&suspended| suspended));
    assert_eq!(session.jvm_pid.load(Ordering::Acquire), 0);

    session.suspended.continued(None, true);
    tokio::time::timeout(Duration::from_secs(2), task).await.unwrap().unwrap();
    assert_eq!(scans.lock().last(), Some(&false));
    assert_eq!(session.jvm_pid.load(Ordering::Acquire), 4242);
}

#[cfg(unix)]
#[tokio::test]
async fn background_scan_finds_a_jdk_17_or_later_while_suspended() {
    let h = harness(Script::default());
    let session = suspended_remote_attach(&h).await;
    let (scans, find) = counting_find(true);
    let task =
        jvm_memory::watch_for_attached_jvm(&session, 5005, find, Duration::from_millis(5), Duration::from_secs(5));
    tokio::time::timeout(Duration::from_secs(2), task).await.unwrap().unwrap();
    assert_eq!(*scans.lock(), [true]);
    assert_eq!(session.jvm_pid.load(Ordering::Acquire), 4242);
}

#[cfg(unix)]
#[tokio::test]
async fn background_scan_keeps_a_known_pid_and_stops_with_the_session() {
    let h = harness(Script::default());
    let project = tempfile::tempdir().unwrap();
    let id = h.start(remote_attach("java-debug", project.path())).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let session = h.manager.session(id).unwrap();
    session.suspended.continued(None, true);
    session.jvm_pid.store(7, Ordering::Release);
    let watch = |find| {
        jvm_memory::watch_for_attached_jvm(&session, 5005, find, Duration::from_millis(5), Duration::from_secs(5))
    };
    let (scans, find) = counting_find(true);
    tokio::time::timeout(Duration::from_secs(2), watch(find)).await.unwrap().unwrap();
    assert!(scans.lock().is_empty(), "a known pid needs no scan");
    assert_eq!(session.jvm_pid.load(Ordering::Acquire), 7);

    // A refresh stores the pid while this scan is still running.
    session.jvm_pid.store(0, Ordering::Release);
    let racing = session.clone();
    let find = move |_| {
        racing.jvm_pid.store(7, Ordering::Release);
        Some(4242)
    };
    let task =
        jvm_memory::watch_for_attached_jvm(&session, 5005, find, Duration::from_millis(5), Duration::from_secs(5));
    tokio::time::timeout(Duration::from_secs(2), task).await.unwrap().unwrap();
    assert_eq!(session.jvm_pid.load(Ordering::Acquire), 7, "a pid stored first is kept");

    h.manager.stop(id).await.unwrap();
    let (scans, find) = counting_find(true);
    tokio::time::timeout(Duration::from_secs(2), watch(find)).await.unwrap().unwrap();
    assert!(scans.lock().is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn unknown_pid_reports_no_jvm_process() {
    let h = harness(Script::default());
    let id = h.start(java_config("launch")).await.unwrap();
    assert!(h.manager.capabilities(id).unwrap().jvm_memory);
    assert_eq!(
        h.manager.jvm_memory_classes(id).await.unwrap(),
        JvmMemoryResult::Unavailable { reason: JvmMemoryUnavailable::NoJvmProcess, can_count_when_paused: false }
    );
}

fn kotlin_attach(project: &std::path::Path, host: &str, port: u16) -> LaunchConfig {
    LaunchConfig {
        adapter: kotlin::ADAPTER.into(),
        cwd: Some(project.to_owned().into()),
        extra_json: Some(json!({"projectRoot": project, "hostName": host, "port": port}).to_string()),
        ..java_config("attach")
    }
}

#[test]
fn link_options_hold_only_for_fwcd() {
    assert!(kotlin::link_options(kotlin::ADAPTER).hold_resumes);
    assert!(!kotlin::link_options(kotlin_lsp::ADAPTER).hold_resumes);
    assert!(!kotlin::link_options("x").hold_resumes);
}

#[tokio::test]
async fn kotlin_session_installs_link_inspector() {
    let h = harness(Script::default());
    let project = tempfile::tempdir().unwrap();
    let id = h.start(kotlin_attach(project.path(), "127.0.0.1", 5005)).await.unwrap();
    let session = h.manager.session(id).unwrap();
    assert!(session.jdwp_link.lock().is_some());
    assert!(session.jvm_inspector.lock().is_some());
}

#[tokio::test]
async fn attach_target_recorded_before_kotlin_rewrite() {
    let h = harness(Script::default());
    let project = tempfile::tempdir().unwrap();
    let id = h.start(kotlin_attach(project.path(), "10.0.0.5", 5005)).await.unwrap();
    let session = h.manager.session(id).unwrap();
    assert_eq!(session.attach_target.get(), Some(&("10.0.0.5".to_owned(), 5005)));
    let sent = &h.request("attach")["arguments"];
    assert_eq!(sent["hostName"], "127.0.0.1");
    let link_port = sent["port"].as_u64().unwrap();
    assert!(link_port != 0 && link_port != 5005);
}

#[tokio::test]
async fn java_attach_records_target() {
    let h = harness(Script::default());
    let mut cfg = java_config("attach");
    cfg.extra_json = Some(json!({"hostName": "localhost", "port": 5005}).to_string());
    let id = h.start(cfg).await.unwrap();
    let session = h.manager.session(id).unwrap();
    assert_eq!(session.attach_target.get(), Some(&("localhost".to_owned(), 5005)));
    assert!(session.jdwp_link.lock().is_none());
    assert!(session.jvm_inspector.lock().is_none());
}

#[tokio::test]
async fn attach_target_recorded_for_any_adapter() {
    let h = harness(Script::default());
    let mut cfg = java_config("attach");
    // "x" is not a registered adapter; debugpy has no JVM link or memory support.
    cfg.adapter = "debugpy".into();
    cfg.extra_json = Some(json!({"hostName": "h", "port": 7}).to_string());
    let id = h.start(cfg).await.unwrap();
    assert_eq!(h.manager.session(id).unwrap().attach_target.get(), Some(&("h".to_owned(), 7)));
}

#[tokio::test]
async fn launch_sessions_have_no_attach_target() {
    let h = harness(Script::default());
    let id = h.start(java_config("launch")).await.unwrap();
    assert_eq!(h.manager.session(id).unwrap().attach_target.get(), None);
}

#[tokio::test]
async fn closing_the_session_drops_the_link() {
    let h = harness(Script { hang_up_on_pause: true, ..Script::default() });
    let project = tempfile::tempdir().unwrap();
    let id = h.start(kotlin_attach(project.path(), "127.0.0.1", 5005)).await.unwrap();
    let session = h.manager.session(id).unwrap();
    assert!(session.jdwp_link.lock().is_some() && session.jvm_inspector.lock().is_some());
    let _ = session.conn.request_timeout("pause", json!({"threadId": 1}), Duration::from_secs(2)).await;
    for _ in 0..200 {
        if h.manager.session(id).is_err() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(session.jdwp_link.lock().is_none());
    assert!(session.jvm_inspector.lock().is_none());
}

/// kotlin-lsp's debugger, reached through the language server's `debugServer` port (the fake ignores it).
fn kotlin_lsp_attach(project: &std::path::Path) -> LaunchConfig {
    LaunchConfig {
        adapter: kotlin_lsp::ADAPTER.into(),
        request: "attach".into(),
        cwd: Some(project.to_owned().into()),
        extra_json: Some(
            json!({"debugServer": 4711, "hostName": "127.0.0.1", "port": 5005, "projectRoot": project}).to_string(),
        ),
        ..config()
    }
}

#[tokio::test]
async fn kotlin_lsp_initializes_as_intellij_jvm() {
    let project = tempfile::tempdir().unwrap();
    for (config, adapter_id, invalidated) in [
        (kotlin_lsp_attach(project.path()), "intellij_jvm", true),
        (kotlin_attach(project.path(), "127.0.0.1", 5005), "kotlin-debug-adapter", false),
    ] {
        let h = harness(Script::default());
        let id = h.start(config).await.unwrap();
        let init = &h.request("initialize")["arguments"];
        assert_eq!(init["adapterID"], adapter_id);
        assert_eq!(init["supportsInvalidatedEvent"], invalidated, "{adapter_id}");
        h.manager.stop(id).await.unwrap();
    }
}

#[tokio::test]
async fn kotlin_lsp_gets_real_paths_and_its_link_holds_nothing() {
    let h = harness(Script::default());
    let project = tempfile::tempdir().unwrap();
    let path = project.path().join("Main.kt");
    std::fs::write(&path, "package org.example\nfun main() {}\n").unwrap();
    h.manager.set_breakpoints(&h.owner.key, path.clone(), vec![bp(1)]).await.unwrap();
    let id = h.start(kotlin_lsp_attach(project.path())).await.unwrap();
    assert_eq!(h.request("setBreakpoints")["arguments"]["source"]["path"], json!(path));
    let sent = &h.request("attach")["arguments"];
    assert_eq!(sent["projectRoot"], json!(project.path()));
    assert!(sent.get("debugServer").is_none());
    assert_eq!(sent["hostName"], "127.0.0.1");
    let link_port = sent["port"].as_u64().unwrap();
    assert!(link_port != 0 && link_port != 5005);
    let session = h.manager.session(id).unwrap();
    assert!(session.kotlin_mirror.lock().is_none());
    assert!(session.jdwp_link.lock().is_some() && session.jvm_inspector.lock().is_some());
    assert_eq!(session.attach_target.get(), Some(&("127.0.0.1".to_owned(), 5005)));
    assert!(!kotlin::link_options(&session.adapter).hold_resumes);
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn kotlin_lsp_waits_for_the_configuration_done_reply() {
    let project = tempfile::tempdir().unwrap();
    // fwcd never answers it (`kotlin_configures_without_configuration_done_response`).
    let h = harness(Script { ignore_configuration_done: true, ..Default::default() });
    let fwcd = h.start(kotlin_attach(project.path(), "127.0.0.1", 5005));
    let id = tokio::time::timeout(Duration::from_secs(2), fwcd).await.unwrap().unwrap();
    h.manager.stop(id).await.unwrap();

    tokio::time::pause();
    let h = harness(Script { ignore_configuration_done: true, ..Default::default() });
    let started = tokio::time::Instant::now();
    let err = h.start(kotlin_lsp_attach(project.path())).await.unwrap_err();
    assert!(started.elapsed() >= REQUEST_TIMEOUT, "{:?}", started.elapsed());
    assert!(err.message.contains("configurationDone"), "{err:?}");
    assert!(h.manager.sessions(None).is_empty());
}

#[tokio::test]
async fn kotlin_lsp_sessions_have_the_memory_tab() {
    let h = harness(Script::default());
    let project = tempfile::tempdir().unwrap();
    let id = h.start(kotlin_lsp_attach(project.path())).await.unwrap();
    assert!(h.manager.capabilities(id).unwrap().jvm_memory);
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn losing_the_kotlin_lsp_connection_ends_the_session() {
    let h = harness(Script { hang_up_after_stop: true, ..Script::default() });
    let project = tempfile::tempdir().unwrap();
    let id = h.start(kotlin_lsp_attach(project.path())).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let session = h.manager.session(id).unwrap();
    assert!(session.jdwp_link.lock().is_some());
    let _ = session.conn.request_timeout("threads", Value::Null, Duration::from_secs(2)).await;
    h.wait_event(|e| matches!(e, DebugEvent::Terminated)).await;
    assert!(h.manager.sessions(None).is_empty());
    assert!(session.jdwp_link.lock().is_none());
    assert!(session.jvm_inspector.lock().is_none());
}

/// The reasons of the first `count` stops, once that many arrived.
async fn stop_reasons(h: &Harness, count: usize) -> Vec<String> {
    for _ in 0..200 {
        let reasons: Vec<String> = h
            .events
            .lock()
            .iter()
            .filter_map(|e| match e {
                IdeEvent::Debug { event: DebugEvent::Stopped { reason, .. }, .. } => Some(reason.clone()),
                _ => None,
            })
            .collect();
        if reasons.len() >= count {
            return reasons;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("{count} stops not received; got {:?}", h.events.lock());
}

#[tokio::test]
async fn a_step_stop_is_reported_as_a_step() {
    let project = tempfile::tempdir().unwrap();
    for (config, reason) in [(kotlin_lsp_attach(project.path()), "step"), (config(), "breakpoint")] {
        let h = harness(Script { step_reason: Some("breakpoint"), ..Script::default() });
        let id = h.start(config).await.unwrap();
        h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
        h.manager.step(id, 1, StepKind::Over).await.unwrap();
        assert_eq!(stop_reasons(&h, 2).await, ["breakpoint", reason]);
        h.manager.stop(id).await.unwrap();
    }
}

#[tokio::test]
async fn a_breakpoint_after_continue_stays_a_breakpoint() {
    let h = harness(Script { step_reason: Some("breakpoint"), stop_after_continue: true, ..Script::default() });
    let project = tempfile::tempdir().unwrap();
    let id = h.start(kotlin_lsp_attach(project.path())).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    h.manager.step(id, 1, StepKind::Over).await.unwrap();
    stop_reasons(&h, 2).await;
    // The fake ends `stepIn` with no stop: the `continue` after it decides the next one.
    h.manager.step(id, 1, StepKind::Into).await.unwrap();
    h.manager.resume(id, 1).await.unwrap();
    assert_eq!(stop_reasons(&h, 3).await, ["breakpoint", "step", "breakpoint"]);
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn a_breakpoint_after_a_refused_step_stays_a_breakpoint() {
    let h = harness(Script { refuse_next: true, ..Script::default() });
    let project = tempfile::tempdir().unwrap();
    let id = h.start(kotlin_lsp_attach(project.path())).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    assert!(h.manager.step(id, 1, StepKind::Over).await.is_err());
    assert_eq!(stop_reasons(&h, 2).await, ["breakpoint", "breakpoint"]);
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn a_thread_from_an_earlier_stop_is_refused() {
    let project = tempfile::tempdir().unwrap();
    for (config, kotlin_lsp) in [(kotlin_lsp_attach(project.path()), true), (config(), false)] {
        let h = harness(Script::default());
        let id = h.start(config).await.unwrap();
        h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
        assert_eq!(h.manager.threads(id).await.unwrap().len(), 1);
        let started = tokio::time::Instant::now();
        let stale = h.manager.stack_trace(id, 99).await;
        let asked =
            |command: &str| h.log.lock().iter().any(|m| m["command"] == command && m["arguments"]["threadId"] == 99);
        if kotlin_lsp {
            assert!(stale.is_err() && started.elapsed() < Duration::from_millis(100), "{stale:?}");
            assert!(h.manager.step(id, 99, StepKind::Over).await.is_err());
            assert!(h.manager.resume(id, 99).await.is_err());
            assert!(!asked("stackTrace") && !asked("next") && !asked("continue"));
        } else {
            assert!(stale.is_ok() && asked("stackTrace"), "{stale:?}");
        }
        assert!(h.manager.stack_trace(id, 1).await.is_ok());
        h.manager.stop(id).await.unwrap();
    }
}

#[tokio::test]
async fn a_threads_reply_from_before_a_stop_does_not_vouch_for_its_ids() {
    let h = harness(Script { stop_during_threads: true, ..Script::default() });
    let project = tempfile::tempdir().unwrap();
    let id = h.start(kotlin_lsp_attach(project.path())).await.unwrap();
    h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
    let threads = h.manager.threads(id).await.unwrap();
    // M3 maps kotlin-lsp's threads by these names.
    assert_eq!((threads[0].id, threads[0].name.as_str()), (1, "\"main\"@1"));
    stop_reasons(&h, 2).await;
    assert!(h.manager.stack_trace(id, 1).await.is_err());
    assert!(h.manager.stack_trace(id, 2).await.is_ok());
    h.manager.stop(id).await.unwrap();
}

#[tokio::test]
async fn kotlin_lsp_frames_get_real_paths() {
    let project = tempfile::tempdir().unwrap();
    let at = "at com.x.AppKt.main(App.kt:13)";
    for (config, path, name) in [
        (kotlin_lsp_attach(project.path()), "/p/App.kt", "com.x.AppKt.main(App.kt:13)"),
        (java_config("launch"), "file:///p/App.kt", at),
    ] {
        let script = Script { source_path: Some("file:///p/App.kt".into()), frame_name: Some(at), ..Script::default() };
        let h = harness(script);
        let id = h.start(config).await.unwrap();
        h.wait_event(|e| matches!(e, DebugEvent::Stopped { .. })).await;
        let frames = h.manager.stack_trace(id, 1).await.unwrap();
        assert_eq!(frames[0].path.as_ref().map(|p| p.0.clone()), Some(PathBuf::from(path)));
        assert_eq!(frames[0].name, name);
        h.manager.stop(id).await.unwrap();
    }
}

#[tokio::test]
async fn invalidated_events_reach_the_client() {
    let h = harness(Script { invalidated_after_stop: true, ..Script::default() });
    let project = tempfile::tempdir().unwrap();
    let id = h.start(kotlin_lsp_attach(project.path())).await.unwrap();
    match h.wait_event(|e| matches!(e, DebugEvent::Invalidated { .. })).await {
        DebugEvent::Invalidated { areas } => assert_eq!(areas, ["variables"]),
        other => panic!("{other:?}"),
    }
    h.manager.stop(id).await.unwrap();
}
#[cfg(unix)]
#[tokio::test]
async fn rdbg_drains_test_output_after_dap_closes_before_killing_the_process() {
    struct Launcher;
    impl AdapterLauncher for Launcher {
        fn launch(&self, _spec: AdapterSpec, _reuse: Option<u16>) -> LaunchFuture {
            Box::pin(async {
                let (client, server) = tokio::io::duplex(1 << 16);
                tokio::spawn(fake_adapter(server, Arc::default(), Script::default()));
                let mut command = tokio::process::Command::new("/bin/sh");
                ide_core::process::own_group(command.as_std_mut());
                let mut child = command
                    .args(["-c", "sleep 1; printf 'test summary\\n'"])
                    .stdout(std::process::Stdio::piped())
                    .kill_on_drop(true)
                    .spawn()
                    .unwrap();
                let mut stdout = child.stdout.take().unwrap();
                let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
                tokio::spawn(async move {
                    let mut text = String::new();
                    tokio::io::AsyncReadExt::read_to_string(&mut stdout, &mut text).await.unwrap();
                    let _ = tx.send(("stdout", text));
                });
                let (reader, writer) = tokio::io::split(client);
                Ok(AdapterIo {
                    launch_after_configuration: false,
                    reader: Box::new(reader),
                    writer: Box::new(writer),
                    child: Some(child),
                    port: None,
                    stderr: Arc::default(),
                    program_output: Some(rx),
                    elevated: None,
                })
            })
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let manager = DebugManager::with_launcher(Arc::new(LanguageRegistry::from_configs(Vec::new())), Arc::new(Launcher));
    let events = Arc::new(Mutex::new(Vec::new()));
    let collected = events.clone();
    let owner = SessionOwner::new("rdbg-test", Arc::new(move |e| collected.lock().push(e)));
    let id = manager
        .start(
            LaunchConfig { adapter: "rdbg".into(), cwd: Some(dir.path().into()), extra_json: None, ..config() },
            owner,
        )
        .await
        .unwrap();
    manager.session(id).unwrap().conn.close();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !manager.sessions(None).is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(events.lock().iter().any(|e| matches!(e,
        IdeEvent::Debug { event: DebugEvent::Output { output, .. }, .. } if output == "test summary\n"
    )));
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_ends_the_adapter_tree_without_a_process_event() {
    use tokio::io::AsyncBufReadExt;

    let h = harness(Script::default());
    let id = h.start(config()).await.unwrap();
    let session = h.manager.session(id).unwrap();
    let mut command = tokio::process::Command::new("python3");
    ide_core::process::own_group(command.as_std_mut());
    command
        .args([
            "-u",
            "-c",
            "import subprocess,sys,time; subprocess.Popen([sys.executable, '-u', '-c', \
             \"import socket,time; s=socket.socket(); s.bind(('127.0.0.1',0)); s.listen(); \
             print(s.getsockname()[1],flush=True); time.sleep(60)\"]); time.sleep(60)",
        ])
        .stdout(std::process::Stdio::piped());
    let mut child = command.spawn().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let port: u16 = lines.next_line().await.unwrap().unwrap().parse().unwrap();
    assert!(std::net::TcpListener::bind(("127.0.0.1", port)).is_err(), "the descendant holds the port");
    let pid = child.id().unwrap();
    *session.adapter_process.lock() = Some(child);
    session.kill_processes();
    let deadline = Instant::now() + Duration::from_secs(3);
    while std::net::TcpListener::bind(("127.0.0.1", port)).is_err() {
        if Instant::now() >= deadline {
            ide_core::process::kill_tree_of(pid);
            panic!("adapter cleanup left its descendant holding the port");
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    h.manager.stop(id).await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn stop_detaches_from_an_attached_program() {
    let mut child = std::process::Command::new("sleep").arg("60").spawn().unwrap();
    let h = harness(Script { debuggee_pid: Some(child.id()), ..Default::default() });
    let id = h.start(LaunchConfig { request: "attach".into(), ..config() }).await.unwrap();
    h.manager.stop(id).await.unwrap();
    let alive = child.try_wait().unwrap().is_none();
    let _ = child.kill();
    let _ = child.wait();
    assert!(alive, "Stop killed the attached program");
    assert!(!h.commands().contains(&"terminate".to_owned()));
    assert_eq!(h.request("disconnect")["arguments"]["terminateDebuggee"], false);
    assert!(
        !h.events.lock().iter().any(|e| matches!(e, IdeEvent::Debug { event: DebugEvent::Exited { .. }, .. })),
        "detaching from an attached program must not report its exit"
    );
}

/// Xcode Debug: lldb-dap attaches to the app a run launched suspended. Stop ends the app through
/// the debugger; detaching would leave it stopped with the run's SIGTERM, holding the simulator.
#[tokio::test]
async fn stop_ends_a_native_program_a_run_started_for_the_debugger() {
    let h = harness(Script::default());
    let linked = |adapter: &str| LaunchConfig {
        adapter: adapter.into(),
        request: "attach".into(),
        extra_json: Some(json!({ RUN_LINK: 7, "pid": 4242 }).to_string()),
        ..config()
    };
    let id = h.start(linked("lldb-dap")).await.unwrap();
    h.manager.stop(id).await.unwrap();
    assert_eq!(h.request("disconnect")["arguments"]["terminateDebuggee"], true);

    // Another adapter's attach to a run (a Gradle test worker JVM) still only detaches.
    let h = harness(Script::default());
    let id = h.start(linked("debugpy")).await.unwrap();
    h.manager.stop(id).await.unwrap();
    assert_eq!(h.request("disconnect")["arguments"]["terminateDebuggee"], false);
}

/// Xcode Debug's attach goes to the shared lldb-dap server, which keeps the system libraries
/// parsed by earlier sessions (#6665 E7); other sessions start their own adapter.
#[tokio::test]
async fn only_an_lldb_dap_attach_to_a_run_shares_the_server() {
    struct CaptureLauncher {
        inner: FakeLauncher,
        shared: Arc<parking_lot::Mutex<Vec<bool>>>,
    }
    impl AdapterLauncher for CaptureLauncher {
        fn launch(&self, spec: AdapterSpec, reuse: Option<u16>) -> LaunchFuture {
            self.shared.lock().push(spec.shared);
            self.inner.launch(spec, reuse)
        }
    }
    let shared: Arc<parking_lot::Mutex<Vec<bool>>> = Arc::default();
    let launcher = CaptureLauncher {
        inner: FakeLauncher { log: Arc::default(), script: Script::default() },
        shared: shared.clone(),
    };
    let manager = DebugManager::with_launcher(Arc::new(LanguageRegistry::from_configs(Vec::new())), Arc::new(launcher));
    let session = |adapter: &str, request: &str, linked: bool, xcode: bool| LaunchConfig {
        adapter: adapter.into(),
        request: request.into(),
        extra_json: Some(
            if linked {
                json!({ RUN_LINK: 7, XCODE_ATTACH: xcode, "pid": 4242 })
            } else {
                json!({ XCODE_ATTACH: xcode, "pid": 4242 })
            }
            .to_string(),
        ),
        ..config()
    };
    for launch in [
        session("lldb-dap", "attach", true, true),
        session("lldb-dap", "attach", true, false),
        session("lldb-dap", "attach", false, true),
        session("lldb-dap", "launch", true, true),
        session("debugpy", "attach", true, true),
    ] {
        let (owner, _) = recording_owner("main");
        manager.start(launch, owner).await.unwrap();
    }
    assert_eq!(*shared.lock(), [true, false, false, false, false]);
}

/// LLDB leaves a breakpoint it can't bind unverified without a reason: say what may be wrong
/// (#6665 E1b: Xcode's debug info had `/tmp/…` for a project under `/private/tmp`).
#[tokio::test]
async fn an_unbound_native_breakpoint_says_why() {
    for (adapter, hint) in [("lldb-dap", true), ("codelldb", true), ("debugpy", false)] {
        let h = harness(Script { unbound_breakpoints: true, ..Script::default() });
        h.start(LaunchConfig { adapter: adapter.into(), ..config() }).await.unwrap();
        let path = PathBuf::from("/private/tmp/app/Counter.swift");
        let states = h.manager.set_breakpoints(&h.owner.key, path, vec![bp(6)]).await.unwrap();
        assert!(!states[0].verified);
        assert_eq!(states[0].message.as_deref() == Some(crate::session::UNBOUND_NATIVE), hint, "{adapter}");
    }

    // Bound once the module loads (lldb-dap's `breakpoint` event has no message): the hint goes.
    let path = PathBuf::from("/private/tmp/app/Counter.swift");
    let h = harness(Script { unbound_breakpoints: true, ..Script::default() });
    h.start(LaunchConfig { adapter: "lldb-dap".into(), ..config() }).await.unwrap();
    h.manager.set_breakpoints(&h.owner.key, path.clone(), vec![bp(6)]).await.unwrap();
    assert!(h.manager.update_breakpoint_state(&path, 0, &json!({"id": 1, "verified": true, "line": 7})));
    assert_eq!(h.manager.breakpoint_states(&path)[0].message, None);
}

#[tokio::test]
async fn cell_breakpoints_go_only_to_their_notebooks_kernel_session() {
    use crate::jvm_memory::test_support::bare_session_of;
    use std::path::Path;
    let (a, b) = ("vscode-notebook-cell:/p/a.ipynb#c1", "vscode-notebook-cell:/p/b.ipynb#c1");
    let mut kernel = bare_session_of(crate::NOTEBOOK_ADAPTER, "attach");
    std::sync::Arc::get_mut(&mut kernel.session).unwrap().notebook_cells =
        Some("vscode-notebook-cell:/p/a.ipynb#".into());
    let python = bare_session_of("debugpy", "launch");
    assert!(kernel.session.takes(Path::new(a)));
    assert!(!kernel.session.takes(Path::new(b)), "another notebook's cells");
    assert!(kernel.session.takes(Path::new("/p/lib.py")), "files the cells may call");
    assert!(!python.session.takes(Path::new(a)));
    assert!(python.session.takes(Path::new("/p/lib.py")));
}
