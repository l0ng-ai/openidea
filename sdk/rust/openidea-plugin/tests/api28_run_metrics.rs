use openidea_plugin::{Error, EventKind, RunMetricsEvent, host, mock::MockHost};
use serde_json::json;

#[test]
fn run_metrics_subscription_requires_the_grant() {
    let mock = MockHost::install().with_capabilities(&["events"]);
    assert!(matches!(host::subscribe(EventKind::RunMetrics), Err(Error::Denied(_))));
    assert!(!mock.subscriptions().contains(&EventKind::RunMetrics));
    let mock = mock.with_capabilities(&["run.metrics"]);
    host::subscribe(EventKind::RunMetrics).unwrap();
    assert!(mock.subscriptions().contains(&EventKind::RunMetrics));
    assert_eq!(EventKind::RunMetrics.name(), "run-metrics");
}

#[test]
fn run_metrics_sample_lists_processes() {
    let sample = json!({
        "event": "sample", "id": "debug-7", "kind": "debug", "atMs": 1766331000000_u64,
        "truncated": false, "processes": [
            {"pid": 1, "parentPid": null, "name": "shell", "residentBytes": null, "cpuPercent": null, "threads": 0},
            {"pid": 2, "parentPid": 1, "name": "app", "residentBytes": 456, "cpuPercent": 37.5, "threads": 4}
        ]
    });
    let mut extended = sample.clone();
    extended["future"] = json!(true);
    extended["processes"][0]["future"] = json!(123);
    let event: RunMetricsEvent = serde_json::from_value(extended).unwrap();
    let RunMetricsEvent::Sample { processes, truncated: false, .. } = &event else { panic!() };
    let [root, child]: &[openidea_plugin::ProcessSample] = processes.as_slice() else { panic!() };
    assert_eq!((root.resident_bytes, root.cpu_percent, root.threads), (None, None, Some(0)));
    assert_eq!(child.parent_pid, Some(root.pid));
    assert_eq!(serde_json::to_value(event).unwrap(), sample);
}

#[test]
fn an_unknown_run_metrics_event_parses_as_unknown() {
    let event = json!({"event": "future", "id": "run-1"});
    assert_eq!(serde_json::from_value::<RunMetricsEvent>(event).unwrap(), RunMetricsEvent::Unknown);
}
