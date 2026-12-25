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
fn run_metrics_payload_tells_unavailable_from_zero() {
    let sample = json!({
        "event": "sample", "id": "debug-7", "kind": "debug", "atMs": 1766331000000_u64,
        "residentBytes": null, "cpuPercent": null, "threads": 0
    });
    let event: RunMetricsEvent = serde_json::from_value(sample.clone()).unwrap();
    assert!(matches!(event, RunMetricsEvent::Sample { resident_bytes: None, cpu_percent: None, threads: Some(0), .. }));
    assert_eq!(serde_json::to_value(event).unwrap(), sample);
}
