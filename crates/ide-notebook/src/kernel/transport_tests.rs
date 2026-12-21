use super::*;
use serde_json::json;

fn frame(channel: Channel, parent: &str, kind: &str, content: Value) -> Frame {
    Frame { channel, parent: parent.into(), kind: kind.into(), content, date: None, bytes: 1, _permit: None }
}

#[test]
fn completion_requires_both_channels_in_either_order_and_ignores_old_requests() {
    for idle_first in [false, true] {
        let mut completion = Completion::default();
        let idle = frame(Channel::Iopub, "current", "status", json!({"execution_state":"idle"}));
        let reply = frame(Channel::Shell, "current", "execute_reply", json!({"status":"error","execution_count":7}));
        let old_idle = frame(Channel::Iopub, "old-generation", "status", json!({"execution_state":"idle"}));
        let old_reply =
            frame(Channel::Shell, "old-generation", "execute_reply", json!({"status":"ok","execution_count":99}));
        completion.observe(&old_reply, "current").unwrap();
        completion.observe(&old_idle, "current").unwrap();
        assert!(!completion.complete());
        let (first, second) = if idle_first { (&idle, &reply) } else { (&reply, &idle) };
        completion.observe(first, "current").unwrap();
        assert!(!completion.complete(), "one channel cannot finalize execution");
        completion.observe(second, "current").unwrap();
        assert!(completion.complete());
        let result = completion.reply.unwrap();
        assert_eq!(result.status, "error");
        assert_eq!(result.execution_count, Some(7));
    }
}

#[test]
fn wrong_channel_cannot_forge_execution_completion() {
    let mut completion = Completion::default();
    completion
        .observe(&frame(Channel::Iopub, "run", "execute_reply", json!({"status":"ok","execution_count":2})), "run")
        .unwrap();
    completion.observe(&frame(Channel::Shell, "run", "status", json!({"execution_state":"idle"})), "run").unwrap();
    assert!(!completion.complete());
    assert!(completion.reply.is_none());
    assert!(!completion.idle);
}

#[test]
fn malformed_reply_is_rejected_instead_of_reported_as_success() {
    for content in [
        json!({"status":"unexpected"}),
        json!({"execution_count":1}),
        json!({"status":"ok","execution_count":-1}),
        json!({"status":"ok","execution_count":4294967296_u64}),
    ] {
        let mut completion = Completion::default();
        let error = completion.observe(&frame(Channel::Shell, "run", "execute_reply", content), "run").unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Protocol);
        assert!(!completion.complete());
    }
}

fn sized(channel: Channel, kind: &str, bytes: usize) -> Frame {
    Frame { bytes, ..frame(channel, "run", kind, json!({})) }
}

#[test]
fn output_budget_stops_at_byte_or_message_boundary_without_wrapping() {
    let stream = |bytes| sized(Channel::Iopub, "stream", bytes);
    let mut messages = Budget::default();
    for _ in 0..MAX_OUTPUT_MESSAGES {
        assert_eq!(messages.decide(&stream(0)), BudgetDecision::Forward);
    }
    // Status, replies, tracebacks and non-iopub frames are not output and never spend the budget.
    assert_eq!(
        messages.decide(&sized(Channel::Iopub, "status", usize::MAX)),
        BudgetDecision::Forward,
        "status is not output"
    );
    assert_eq!(
        messages.decide(&sized(Channel::Shell, "execute_reply", usize::MAX)),
        BudgetDecision::Forward,
        "execute_reply is not output"
    );
    assert_eq!(messages.decide(&sized(Channel::Iopub, "error", usize::MAX)), BudgetDecision::Forward);
    assert_eq!(messages.decide(&sized(Channel::Shell, "stream", usize::MAX)), BudgetDecision::Forward);
    assert_eq!(messages.messages, MAX_OUTPUT_MESSAGES);
    assert_eq!(messages.bytes, 0);
    assert_eq!(messages.decide(&stream(0)), BudgetDecision::Truncated { reason: "messages" });
    assert_eq!(messages.decide(&stream(0)), BudgetDecision::Drop);
    assert_eq!(messages.decide(&sized(Channel::Iopub, "error", 1)), BudgetDecision::Forward);
    // The frame that crosses and the one dropped after it are counted; the traceback is not.
    assert_eq!(messages.messages, MAX_OUTPUT_MESSAGES + 2);
    assert_eq!(messages.bytes, 0);

    let mut bytes = Budget::default();
    assert_eq!(bytes.decide(&stream(MAX_OUTPUT_BYTES)), BudgetDecision::Forward);
    assert_eq!(bytes.decide(&sized(Channel::Iopub, "status", 1)), BudgetDecision::Forward);
    assert_eq!(bytes.decide(&sized(Channel::Shell, "execute_reply", 1)), BudgetDecision::Forward);
    assert_eq!(bytes.decide(&stream(1)), BudgetDecision::Truncated { reason: "bytes" });
    assert_eq!(bytes.decide(&stream(1)), BudgetDecision::Drop);
    assert_eq!(bytes.decide(&sized(Channel::Iopub, "error", usize::MAX)), BudgetDecision::Forward);
    // The dropped frame is counted too; the traceback is not.
    assert_eq!(bytes.bytes, MAX_OUTPUT_BYTES + 2);

    let mut overflow = Budget::default();
    assert_eq!(overflow.decide(&stream(usize::MAX)), BudgetDecision::Truncated { reason: "bytes" });
    assert_eq!(overflow.decide(&stream(1)), BudgetDecision::Drop);
    assert_eq!(overflow.bytes, usize::MAX, "the byte counter must not wrap");
}

#[test]
fn only_dated_execution_messages_are_timed() {
    let dated = |channel, kind: &str, content| Frame {
        date: Some("2026-01-01T00:00:00Z".into()),
        ..frame(channel, "run", kind, content)
    };
    let key = |frame: Frame| timing(&frame).map(|output| output.content["key"].as_str().unwrap().to_owned());
    let state = |state: &str| json!({ "execution_state": state });
    for (channel, kind, content, expected) in [
        (Channel::Iopub, "status", state("busy"), Some("iopub.status.busy")),
        (Channel::Iopub, "status", state("idle"), Some("iopub.status.idle")),
        (Channel::Iopub, "status", state("starting"), None),
        (Channel::Iopub, "execute_input", json!({}), Some("iopub.execute_input")),
        (Channel::Shell, "execute_reply", json!({}), Some("shell.execute_reply")),
        (Channel::Iopub, "execute_reply", json!({}), None),
        (Channel::Iopub, "stream", json!({}), None),
    ] {
        assert_eq!(key(dated(channel, kind, content)).as_deref(), expected, "{kind}");
    }
    assert!(timing(&frame(Channel::Shell, "run", "execute_reply", json!({}))).is_none(), "no date, no time");
    for status in ["ok", "error", "aborted"] {
        let reply = timing(&dated(Channel::Shell, "execute_reply", json!({ "status": status }))).unwrap();
        assert_eq!(reply.content["status"], status);
    }
}
