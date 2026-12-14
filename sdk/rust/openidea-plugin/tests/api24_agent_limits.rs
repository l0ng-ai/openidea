use openidea_plugin::{AgentUsageLimit, Error, EventKind, host, mock::MockHost};

#[test]
fn agent_usage_limits_requires_capability_and_returns_cached_windows() {
    let mock = MockHost::install().with_capabilities(&[]);
    assert!(matches!(host::agent_usage_limits("codex"), Err(Error::Denied(c)) if c == "agents.limits"));
    assert!(matches!(host::subscribe(EventKind::AgentLimitsChanged), Err(Error::Denied(c)) if c == "agents.limits"));

    let mock = mock.with_capabilities(&["agents.limits"]);
    // Empty when the agent has not reported limits yet.
    assert_eq!(host::agent_usage_limits("codex").unwrap(), Vec::new());
    // Rejects empty provider names.
    assert!(matches!(host::agent_usage_limits("  "), Err(Error::Invalid(_))));
    // Subscription works with agents.limits.
    host::subscribe(EventKind::AgentLimitsChanged).unwrap();

    let windows = vec![
        AgentUsageLimit { window: "five_hour".into(), used_percent: 42.5, resets_ms: Some(1_700_000_000_000.0) },
        AgentUsageLimit { window: "seven_day".into(), used_percent: 12.0, resets_ms: None },
    ];
    mock.set_agent_usage_limits("codex", windows.clone());
    assert_eq!(host::agent_usage_limits("codex").unwrap(), windows);
    assert_eq!(host::agent_usage_limits("claude").unwrap(), Vec::new());

    mock.clear_agent_usage_limits("codex");
    assert_eq!(host::agent_usage_limits("codex").unwrap(), Vec::new());
}
