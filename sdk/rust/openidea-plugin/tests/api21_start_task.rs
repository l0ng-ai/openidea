use openidea_plugin::{Error, NewTask, RecordedSession, host, mock::MockHost};

#[test]
fn start_task_needs_agents_and_returns_a_task_id() {
    let mock = MockHost::install().with_capabilities(&[]);
    let task = NewTask { provider: "claude".into(), prompt: "investigate this".into(), fork: None };
    assert!(matches!(host::start_agent_task(&task), Err(Error::Denied(c)) if c == "agents"));
    let mock = mock.with_capabilities(&["agents"]);
    let id = host::start_agent_task(&task).unwrap();
    assert!(!id.is_empty(), "start-task returns the new task id");
    let recorded = mock.agent_tasks();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].provider, "claude");
    assert_eq!(recorded[0].prompt, "investigate this");
    assert!(recorded[0].fork.is_none());
}

#[test]
fn start_task_carries_a_recorded_session_fork() {
    let mock = MockHost::install();
    let task = NewTask {
        provider: "claude".into(),
        prompt: "continue the recording".into(),
        fork: Some(RecordedSession {
            session_id: "11111111-1111-4111-8111-111111111111".into(),
            cwd: "/project".into(),
        }),
    };
    host::start_agent_task(&task).unwrap();
    let recorded = mock.agent_tasks();
    let fork = recorded[0].fork.as_ref().unwrap();
    assert_eq!(fork.session_id, "11111111-1111-4111-8111-111111111111");
    assert_eq!(fork.cwd, "/project");
}
