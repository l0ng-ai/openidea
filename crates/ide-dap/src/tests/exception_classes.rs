//! Exception breakpoints on a chosen class, armed through a session's backend.

use super::*;
use ide_jvm_inspect::{ExceptionArmState, ExceptionClassBreakpoints, ExceptionClassSpec, InspectFuture, VmTarget};

/// The target, the list, and the DAP requests sent before it.
type ArmCall = (VmTarget, Vec<ExceptionClassSpec>, Vec<String>);

/// Records each list it is given with the DAP requests sent before it.
struct FakeArmer {
    log: Log,
    calls: Mutex<Vec<ArmCall>>,
}

impl FakeArmer {
    fn new(h: &Harness) -> Arc<Self> {
        Arc::new(Self { log: h.log.clone(), calls: Mutex::default() })
    }

    fn lists(&self) -> Vec<Vec<String>> {
        self.calls.lock().iter().map(|(_, specs, _)| specs.iter().map(|s| s.class_name.clone()).collect()).collect()
    }

    /// The DAP requests sent before each call.
    fn before(&self) -> Vec<Vec<String>> {
        self.calls.lock().iter().map(|(_, _, sent)| sent.clone()).collect()
    }
}

impl ExceptionClassBreakpoints for FakeArmer {
    fn set<'a>(
        &'a self,
        target: &'a VmTarget,
        breakpoints: &'a [ExceptionClassSpec],
    ) -> InspectFuture<'a, Vec<(String, ExceptionArmState)>> {
        let sent = self
            .log
            .lock()
            .iter()
            .filter(|m| m["type"] == "request")
            .map(|m| m["command"].as_str().unwrap().to_owned())
            .collect();
        self.calls.lock().push((target.clone(), breakpoints.to_vec(), sent));
        let states = breakpoints.iter().map(|b| (b.id.clone(), ExceptionArmState::Armed)).collect();
        Box::pin(async move { Ok(states) })
    }
}

fn class_bp(id: &str, class_name: &str) -> ExceptionClassBreakpoint {
    ExceptionClassBreakpoint {
        id: id.into(),
        class_name: class_name.into(),
        caught: true,
        uncaught: true,
        enabled: true,
        class_filters: vec![],
        class_exclusion_filters: vec![],
    }
}

/// A java-debug attach to a JVM on another machine: the target is known from the request alone.
fn attach() -> LaunchConfig {
    LaunchConfig {
        extra_json: Some(json!({"hostName": "10.0.0.5", "port": 5005}).to_string()),
        ..java_config("attach")
    }
}

async fn start(h: &Harness, config: LaunchConfig, armer: &Arc<FakeArmer>) -> DebugSessionId {
    let backend: Arc<dyn ExceptionClassBreakpoints> = armer.clone();
    h.manager.start_with_exception_classes(config, h.owner.clone(), |_| None, Some(backend)).await.unwrap()
}

#[tokio::test]
async fn armed_after_the_exception_filters_and_before_configuration_done() {
    let h = harness(Script::default());
    let armer = FakeArmer::new(&h);
    let filtered = ExceptionClassBreakpoint {
        caught: false,
        enabled: false,
        class_filters: vec!["com.acme.*".into()],
        class_exclusion_filters: vec!["*Test".into()],
        ..class_bp("b", "com.acme.Boom")
    };
    h.manager
        .set_exception_class_breakpoints("main", vec![class_bp("a", "java.lang.IllegalStateException"), filtered])
        .await;
    start(&h, attach(), &armer).await;

    assert_eq!(armer.before(), [["initialize", "attach", "setExceptionBreakpoints"]]);
    let (target, specs, _) = armer.calls.lock()[0].clone();
    assert_eq!((target.pid, target.attach_host.as_deref(), target.attach_port), (None, Some("10.0.0.5"), Some(5005)));
    assert_eq!(
        specs[1],
        ExceptionClassSpec {
            id: "b".into(),
            class_name: "com.acme.Boom".into(),
            caught: false,
            uncaught: true,
            enabled: false,
            class_filters: vec!["com.acme.*".into()],
            class_exclusion_filters: vec!["*Test".into()],
        }
    );
    assert!(h.commands().contains(&"configurationDone".to_owned()));
}

#[tokio::test]
async fn armed_again_after_every_set_exception_breakpoints() {
    let h = harness(Script::default());
    let armer = FakeArmer::new(&h);
    h.manager.set_exception_class_breakpoints("main", vec![class_bp("a", "com.acme.Boom")]).await;
    start(&h, attach(), &armer).await;
    h.manager.set_exception_breakpoints(BTreeMap::from([("raised".into(), true)]), BTreeMap::new()).await.unwrap();

    assert_eq!(armer.lists(), [["com.acme.Boom"], ["com.acme.Boom"]]);
    let last = armer.before().pop().unwrap();
    assert_eq!(last.iter().filter(|c| *c == "setExceptionBreakpoints").count(), 2, "{last:?}");
}

#[tokio::test]
async fn a_new_list_reaches_the_sessions_that_take_it() {
    let h = harness(Script::default());
    let armer = FakeArmer::new(&h);
    start(&h, attach(), &armer).await;
    let other = h.start(attach()).await.unwrap();
    assert!(armer.lists().is_empty(), "nothing to arm at start");

    h.manager.set_exception_class_breakpoints("main", vec![class_bp("a", "com.acme.Boom")]).await;
    h.manager.set_exception_class_breakpoints("main", vec![]).await;
    assert_eq!(armer.lists(), [vec!["com.acme.Boom".to_owned()], vec![]], "an empty list takes them down");

    let filters = h.manager.exception_filters(None);
    let support = |id| filters.iter().find(|f| f.session == id).unwrap().classes.clone();
    assert_eq!(support(other), None);
    let java = filters.iter().find(|f| f.session != other).unwrap().session;
    assert_eq!(
        support(java),
        Some(ExceptionClassSupport {
            family: "java".into(),
            condition: false,
            class_filters: true,
            catch_filters: false
        })
    );
}

#[tokio::test]
async fn nothing_is_sent_before_the_jvm_is_known() {
    let h = harness(Script::default());
    let armer = FakeArmer::new(&h);
    h.manager.set_exception_class_breakpoints("main", vec![class_bp("a", "com.acme.Boom")]).await;
    // The fake adapter sends no `process` event before `configurationDone`: no pid to name.
    start(&h, java_config("launch"), &armer).await;
    assert!(armer.lists().is_empty());
}

fn exception_requests(h: &Harness) -> Vec<Value> {
    requests(h, "setExceptionBreakpoints")
}

fn java_analyzer() -> LaunchConfig {
    LaunchConfig { adapter: adapter::JAVA_ANALYZER.into(), ..config() }
}

#[tokio::test]
async fn java_analyzer_takes_the_list_as_exception_options() {
    let h = analyzer_harness();
    turn_uncaught(&h, false).await;
    let list = vec![
        class_bp("a", "com.acme.Boom"),
        ExceptionClassBreakpoint { caught: false, ..class_bp("b", "com.acme.Late") },
        ExceptionClassBreakpoint { enabled: false, ..class_bp("c", "com.acme.Off") },
        ExceptionClassBreakpoint { caught: false, uncaught: false, ..class_bp("d", "com.acme.Never") },
    ];
    h.manager.set_exception_class_breakpoints("main", list).await;
    h.start(java_analyzer()).await.unwrap();
    assert_eq!(
        exception_requests(&h),
        [json!({
            "filters": [],
            "exceptionOptions": [
                { "path": [{ "names": ["com.acme.Boom"] }], "breakMode": "always" },
                { "path": [{ "names": ["com.acme.Late"] }], "breakMode": "unhandled" },
            ],
        })]
    );

    h.manager.set_exception_class_breakpoints("main", vec![]).await;
    let last = exception_requests(&h).pop().unwrap();
    assert_eq!(last, json!({ "filters": [] }), "each request replaces the last: this takes them down");
}

#[tokio::test]
async fn any_exception_stops_a_java_analyzer_session_too() {
    let h = analyzer_harness();
    h.start(java_analyzer()).await.unwrap();
    let choose = |any: bool, own: bool| {
        BTreeMap::from([("java-debug:uncaught".to_owned(), any), ("java-analyzer:uncaught".to_owned(), own)])
    };
    for (any, own, sent) in [
        (true, false, json!(["uncaught"])),
        (false, true, json!(["uncaught"])),
        (true, true, json!(["uncaught"])),
        (false, false, json!([])),
    ] {
        h.manager.set_exception_breakpoints(choose(any, own), BTreeMap::new()).await.unwrap();
        assert_eq!(exception_requests(&h).last().unwrap()["filters"], sent, "any {any}, own {own}");
    }
}

fn analyzer_harness() -> Harness {
    harness(Script { exception_options: true, ..Script::default() })
}

fn caught_only(id: &str, class_name: &str) -> ExceptionClassBreakpoint {
    ExceptionClassBreakpoint { uncaught: false, ..class_bp(id, class_name) }
}

fn filtered(id: &str, class_name: &str, pattern: &str) -> ExceptionClassBreakpoint {
    ExceptionClassBreakpoint { class_filters: vec![pattern.into()], ..class_bp(id, class_name) }
}

const CAUGHT_ONLY: &str =
    "Caught-only exception breakpoints stop at uncaught exceptions too: they need java-analyzer 0.3.41 or later";
const FILTERS: &str = "Exception breakpoints with class filters do not stop: they need java-analyzer 0.3.41 or later";
const INVALID: &str = "Exception breakpoints with an invalid class filter do not stop (use a full class name, or one * at the start or end)";

/// `uncaught` is on by default in the fake adapter.
async fn turn_uncaught(h: &Harness, on: bool) {
    let choices = BTreeMap::from([("java-analyzer:uncaught".to_owned(), on)]);
    h.manager.set_exception_breakpoints(choices, BTreeMap::new()).await.unwrap();
}

#[tokio::test]
async fn a_class_breakpoint_leaves_the_all_exception_filters_alone() {
    let h = analyzer_harness();
    turn_uncaught(&h, false).await;
    h.manager.set_exception_class_breakpoints("main", vec![class_bp("a", "com.acme.Boom")]).await;
    h.start(java_analyzer()).await.unwrap();
    let boom = json!([{ "path": [{ "names": ["com.acme.Boom"] }], "breakMode": "always" }]);
    assert_eq!(exception_requests(&h), [json!({ "filters": [], "exceptionOptions": boom })]);
    turn_uncaught(&h, true).await;
    assert_eq!(exception_requests(&h)[1], json!({ "filters": ["uncaught"], "exceptionOptions": boom }));
}

/// A caught-only class sent next to "Any exception" on Caught would stop at uncaught ones for nothing.
#[tokio::test]
async fn only_what_any_exception_leaves_out_is_sent() {
    let h = analyzer_harness();
    let choices = |caught, uncaught| {
        BTreeMap::from([
            ("java-debug:caught".to_owned(), caught),
            ("java-debug:uncaught".to_owned(), uncaught),
            ("java-analyzer:uncaught".to_owned(), false),
        ])
    };
    h.manager.set_exception_breakpoints(choices(true, false), BTreeMap::new()).await.unwrap();
    let list = vec![caught_only("a", "a.Caught"), class_bp("b", "a.Both")];
    h.manager.set_exception_class_breakpoints("main", list).await;
    h.start(java_analyzer()).await.unwrap();
    let both = |mode: &str| json!({ "path": [{ "names": ["a.Both"] }], "breakMode": mode });
    let caught = json!({ "filters": ["caught"], "exceptionOptions": [both("unhandled")] });
    assert_eq!(exception_requests(&h), [caught]);
    assert_eq!(console_lines(&h), [""; 0]);
    h.manager.set_exception_breakpoints(choices(true, true), BTreeMap::new()).await.unwrap();
    assert_eq!(exception_requests(&h)[1], json!({ "filters": ["uncaught", "caught"] }));
}

#[tokio::test]
async fn what_java_analyzer_cannot_honour_is_said_once_per_setting() {
    let h = analyzer_harness();
    turn_uncaught(&h, false).await;
    let list = vec![caught_only("a", "a.Caught"), filtered("b", "a.Filtered", "com.acme.*")];
    h.manager.set_exception_class_breakpoints("main", list.clone()).await;
    h.start(java_analyzer()).await.unwrap();
    assert_eq!(
        exception_requests(&h)[0]["exceptionOptions"],
        json!([{ "path": [{ "names": ["a.Caught"] }], "breakMode": "always" }]),
        "the one with filters is left out"
    );
    let said = [format!("{FILTERS}: a.Filtered\n"), format!("{CAUGHT_ONLY}: a.Caught\n")];
    assert_eq!(console_lines(&h), said);

    h.manager.set_exception_class_breakpoints("main", list).await;
    turn_uncaught(&h, false).await;
    assert_eq!(console_lines(&h).len(), 2, "nothing changed");
    h.manager.set_exception_class_breakpoints("main", vec![filtered("b", "a.Filtered", "org.*")]).await;
    assert_eq!(console_lines(&h)[2..], [format!("{FILTERS}: a.Filtered\n")], "other filters");
    let list = vec![filtered("b", "a.One", "a.*"), filtered("c", "a.Two", "a.*"), filtered("d", "a.One", "b.*")];
    h.manager.set_exception_class_breakpoints("main", list).await;
    assert_eq!(console_lines(&h)[3..], [format!("{FILTERS}: a.One, a.Two\n")]);
}

#[tokio::test]
async fn class_filters_and_caught_only_go_to_a_java_analyzer_that_takes_them() {
    let h = harness(Script { exception_options: true, extended_exception_options: true, ..Script::default() });
    turn_uncaught(&h, false).await;
    let list = vec![
        ExceptionClassBreakpoint {
            class_exclusion_filters: vec!["*Test".into()],
            ..filtered("a", "a.Filtered", "com.acme.*")
        },
        caught_only("b", "a.Caught"),
        class_bp("c", "a.Both"),
        filtered("d", "a.Invalid", "com.*.acme"),
    ];
    h.manager.set_exception_class_breakpoints("main", list).await;
    h.start(java_analyzer()).await.unwrap();
    assert_eq!(
        exception_requests(&h)[0]["exceptionOptions"],
        json!([
            {
                "path": [{ "names": ["a.Filtered"] }],
                "breakMode": "always",
                "classFilters": ["com.acme.*"],
                "classExclusionFilters": ["*Test"],
            },
            { "path": [{ "names": ["a.Caught"] }], "breakMode": "caught" },
            { "path": [{ "names": ["a.Both"] }], "breakMode": "always" },
        ]),
        "an invalid pattern would fail the request for all of them"
    );
    assert_eq!(console_lines(&h), [format!("{INVALID}: a.Invalid\n")]);
}

/// An older java-analyzer gets a caught-only entry as "always", which covers uncaught throws too.
#[tokio::test]
async fn a_caught_only_twin_does_not_hide_an_invalid_pattern() {
    let h = harness(Script { exception_options: true, extended_exception_options: true, ..Script::default() });
    turn_uncaught(&h, false).await;
    let late = ExceptionClassBreakpoint { caught: false, ..filtered("b", "a.Twice", "com.*.acme") };
    h.manager.set_exception_class_breakpoints("main", vec![caught_only("a", "a.Twice"), late]).await;
    h.start(java_analyzer()).await.unwrap();
    assert_eq!(
        exception_requests(&h)[0]["exceptionOptions"],
        json!([{ "path": [{ "names": ["a.Twice"] }], "breakMode": "caught" }])
    );
    assert_eq!(console_lines(&h), [format!("{INVALID}: a.Twice\n")]);
}

/// Each window keeps its own, also while another one sends its list or the window closes.
#[tokio::test]
async fn class_filters_reach_only_java_analyzer_sessions_of_their_window() {
    let h = harness(Script { exception_options: true, extended_exception_options: true, ..Script::default() });
    turn_uncaught(&h, false).await;
    let (other, other_events) = recording_owner("other");
    let list = vec![filtered("a", "a.Filtered", "com.acme.*"), filtered("b", "a.Invalid", "com.*.acme")];
    h.manager.set_exception_class_breakpoints("main", list).await;
    h.manager.start(java_analyzer(), other).await.unwrap();
    assert_eq!(exception_requests(&h), [json!({ "filters": [] })], "the other window's session");

    h.start(java_analyzer()).await.unwrap();
    let mine = json!({ "path": [{ "names": ["a.Filtered"] }], "breakMode": "always", "classFilters": ["com.acme.*"] });
    assert_eq!(exception_requests(&h)[1]["exceptionOptions"], json!([mine]));
    h.manager.forget_breakpoints("main");
    h.manager.set_exception_class_breakpoints("other", vec![class_bp("c", "a.Plain")]).await;
    let plain = json!({ "path": [{ "names": ["a.Plain"] }], "breakMode": "always" });
    let mut sent: Vec<_> = exception_requests(&h)[2..].iter().map(|r| r["exceptionOptions"].clone()).collect();
    sent.sort_by_key(|o| o.as_array().unwrap().len());
    assert_eq!(sent, [json!([plain]), json!([mine, plain])]);

    assert_eq!(console_lines(&h), [format!("{INVALID}: a.Invalid\n")]);
    let noted = |e: &IdeEvent| format!("{e:?}").contains("a.Invalid");
    assert!(!other_events.lock().iter().any(noted), "nothing is said about another window's");
}

/// The last update counts as a whole: its filtered and plain breakpoints are never mixed with another's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn updates_at_the_same_time_are_not_mixed() {
    let h = harness(Script { exception_options: true, extended_exception_options: true, ..Script::default() });
    turn_uncaught(&h, false).await;
    h.start(java_analyzer()).await.unwrap();
    // Long lists: reading one keeps the next update waiting.
    let list = |filters: &str| -> Vec<_> {
        let one = |i| ExceptionClassBreakpoint {
            class_filters: filters.split_whitespace().map(str::to_owned).collect(),
            ..class_bp("a", &format!("a.Boom{i}"))
        };
        (0..200).map(one).collect()
    };
    let lists = [list("com.acme.*"), list("")];
    for round in 0..50 {
        let updates: Vec<_> = (0..8)
            .map(|i| {
                let (manager, list) = (h.manager.clone(), lists[i % 2].clone());
                tokio::spawn(async move { manager.set_exception_class_breakpoints("main", list).await })
            })
            .collect();
        for update in updates {
            update.await.unwrap();
        }
        let last = exception_requests(&h).pop().unwrap();
        assert_eq!(last["exceptionOptions"].as_array().map(Vec::len), Some(200), "round {round}");
    }
}

#[test]
fn class_patterns_take_one_star_at_an_end() {
    for good in ["com.acme.*", "*Test", "com.acme.Outer$Inner", "*"] {
        assert!(crate::exception_classes::is_class_pattern(good), "{good}");
    }
    for bad in ["", "**", "*a*", "a*b", "com.*.acme"] {
        assert!(!crate::exception_classes::is_class_pattern(bad), "{bad}");
    }
}

#[tokio::test]
async fn nothing_is_said_when_the_session_stops_as_asked_anyway() {
    let h = analyzer_harness();
    // Uncaught exceptions of every class stop already.
    h.manager.set_exception_class_breakpoints("main", vec![caught_only("a", "a.Caught")]).await;
    h.start(java_analyzer()).await.unwrap();
    assert_eq!(console_lines(&h), [""; 0]);

    // The same class without filters, or a breakpoint that is off.
    let off = ExceptionClassBreakpoint { enabled: false, ..filtered("d", "a.Off", "com.*") };
    let list = vec![filtered("b", "a.Twice", "com.*"), class_bp("c", "a.Twice"), off];
    h.manager.set_exception_class_breakpoints("main", list).await;
    assert_eq!(console_lines(&h), [""; 0]);
    assert_eq!(
        exception_requests(&h).last().unwrap()["exceptionOptions"],
        json!([{ "path": [{ "names": ["a.Twice"] }], "breakMode": "always" }]),
        "only the filtered one is left out"
    );
}

#[tokio::test]
async fn a_java_analyzer_without_exception_options_says_so() {
    let h = harness(Script::default());
    h.manager.set_exception_class_breakpoints("main", vec![class_bp("a", "a.Boom")]).await;
    h.start(java_analyzer()).await.unwrap();
    assert_eq!(exception_requests(&h), [json!({ "filters": ["uncaught"] })]);
    let text = "Exception breakpoints on a chosen class are not supported by this version of java-analyzer: a.Boom\n";
    assert_eq!(console_lines(&h), [text]);
}

#[tokio::test]
async fn other_adapters_get_the_request_they_always_got() {
    for name in ["java-debug", "js-debug", "netcoredbg", "codelldb"] {
        let h = analyzer_harness();
        h.manager.set_exception_class_breakpoints("main", vec![caught_only("a", "a.Boom")]).await;
        let choices = BTreeMap::from([("java-debug:raised".to_owned(), true)]);
        h.manager.set_exception_breakpoints(choices.clone(), BTreeMap::new()).await.unwrap();
        h.start(LaunchConfig { adapter: name.into(), ..config() }).await.unwrap();
        h.manager.set_exception_class_breakpoints("main", vec![class_bp("a", "a.Other")]).await;
        let filters = if name == "java-debug" { json!(["raised", "uncaught"]) } else { json!(["uncaught"]) };
        assert_eq!(exception_requests(&h), [json!({ "filters": filters })], "{name}");
        assert_eq!(console_lines(&h), [""; 0], "{name}");
    }
}

#[tokio::test]
async fn a_refused_request_does_not_fail_the_start() {
    let h = harness(Script { exception_options: true, refuse_exception_breakpoints: true, ..Script::default() });
    h.manager.set_exception_class_breakpoints("main", vec![class_bp("a", "a.Boom")]).await;
    h.start(java_analyzer()).await.unwrap();
    assert!(h.commands().contains(&"configurationDone".to_owned()));
}

#[tokio::test]
async fn what_changes_while_the_session_starts_reaches_it() {
    let release = Arc::new(tokio::sync::Notify::new());
    let h = Arc::new(harness(Script {
        exception_options: true,
        java_resume_during_request: Some(("configurationDone", release.clone())),
        ..Script::default()
    }));
    let starting = tokio::spawn({
        let h = h.clone();
        async move { h.start(java_analyzer()).await.unwrap() }
    });
    // Sent while `configurationDone` waits for its answer.
    h.wait_event(|e| matches!(e, DebugEvent::Continued { .. })).await;
    let choices = BTreeMap::from([("java-debug:caught".into(), true), ("java-analyzer:uncaught".into(), false)]);
    // The changes are polled first: they are made before the start goes on.
    let change = async {
        tokio::join!(
            h.manager.set_exception_class_breakpoints("main", vec![class_bp("a", "a.Boom")]),
            h.manager.set_exception_breakpoints(choices, BTreeMap::new()),
        )
    };
    let (_, ()) = tokio::join!(change, async { release.notify_one() });
    starting.await.unwrap();
    let boom = json!([{ "path": [{ "names": ["a.Boom"] }], "breakMode": "unhandled" }]);
    assert_eq!(exception_requests(&h).last(), Some(&json!({ "filters": ["caught"], "exceptionOptions": boom })));
}
