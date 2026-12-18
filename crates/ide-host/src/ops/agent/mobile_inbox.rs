use ide_agent::{AgentAttentionReason, AgentEntry, AgentEvent, AgentStatus, AgentTask};
use serde::Serialize;
use specta::Type;
use std::collections::HashSet;
use std::path::Path;

#[derive(Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentInboxTask {
    id: String,
    title: String,
    provider: String,
    remote: Option<String>,
    status: AgentStatus,
    updated_ms: f64,
    unread: bool,
    interrupted: bool,
}

impl AgentInboxTask {
    pub(super) fn project(task: AgentTask, root: &Path) -> Option<Self> {
        // A trusted project's subscription can include host-wide chat automations.
        if task.automation.is_some() && !task.project_root.as_ref().is_some_and(|p| p.0 == root) {
            return None;
        }
        Some(Self {
            id: task.id,
            title: task.title.chars().take(160).collect(),
            provider: task.provider,
            remote: task.remote.map(|r| r.label),
            status: task.status,
            updated_ms: task.updated_ms,
            unread: task.unread,
            interrupted: task.interrupted.is_some(),
        })
    }
}

#[derive(Serialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
enum AgentInboxId {
    Permission { id: u32 },
    Question { id: String },
}

#[derive(Serialize, Type)]
pub struct AgentInboxRequest {
    request: AgentInboxId,
    question: bool,
    open: bool,
}

fn decision(entry: &AgentEntry) -> Option<AgentInboxRequest> {
    match entry {
        AgentEntry::Question { id, chosen, .. } => Some(AgentInboxRequest {
            request: AgentInboxId::Question { id: id.clone() },
            question: true,
            open: chosen.is_none() && !id.starts_with("openidea-history/"),
        }),
        AgentEntry::Permission { id, chosen, questions, form, .. } => Some(AgentInboxRequest {
            request: AgentInboxId::Permission { id: *id },
            question: !questions.is_empty() || form.is_some(),
            open: chosen.is_none(),
        }),
        _ => None,
    }
}

pub(super) fn requests(entries: &[AgentEntry]) -> Vec<(u32, AgentInboxRequest)> {
    entries.iter().enumerate().filter_map(|(i, e)| Some((i as u32, decision(e)?))).collect()
}

#[derive(Serialize, Type)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AgentInboxEvent {
    Task { task: AgentInboxTask },
    Removed { id: String },
    Truncated { task: String, length: u32 },
    Entry { task: String, index: u32, decision: Option<AgentInboxRequest> },
    Attention { task: String, event_id: String, reason: AgentAttentionReason },
}

impl AgentInboxEvent {
    /// `hidden` collects the tasks [`AgentInboxTask::project`] leaves out, so their later events are dropped too.
    pub(super) fn project(event: AgentEvent, root: &Path, hidden: &mut HashSet<String>) -> Option<Self> {
        Some(match event {
            AgentEvent::Task { task } => {
                let id = task.id.clone();
                let Some(task) = AgentInboxTask::project(*task, root) else {
                    hidden.insert(id);
                    return None;
                };
                hidden.remove(&id);
                Self::Task { task }
            }
            AgentEvent::Removed { id } if hidden.remove(&id) => return None,
            AgentEvent::Removed { id } => Self::Removed { id },
            AgentEvent::Truncated { task, .. }
            | AgentEvent::Entry { task, .. }
            | AgentEvent::Attention { task, .. }
                if hidden.contains(&task) =>
            {
                return None;
            }
            AgentEvent::Truncated { task, length } => Self::Truncated { task, length },
            // Even an ordinary entry can replace a pending prompt at this index.
            AgentEvent::Entry { task, subagent: None, index, entry } => {
                Self::Entry { task, index, decision: decision(&entry) }
            }
            AgentEvent::Attention { task, event_id, reason } => Self::Attention { task, event_id, reason },
            _ => return None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inbox_keeps_decision_positions_without_sending_the_transcript_or_answers() {
        let entries = [
            AgentEntry::Agent { text: "private output".into() },
            AgentEntry::Permission {
                id: 4,
                title: "private title".into(),
                command: Some("private command".into()),
                options: vec![],
                questions: vec![],
                form: None,
                url_elicitation: None,
                chosen: None,
            },
            AgentEntry::Question {
                id: "q".into(),
                title: "private question".into(),
                questions: vec![],
                chosen: Some("private answer".into()),
            },
        ];
        let json = serde_json::to_value(requests(&entries)).unwrap();
        let mut hidden = HashSet::from(["other".to_owned()]);
        let entry =
            |task: &str| AgentEvent::Entry { task: task.into(), subagent: None, index: 1, entry: entries[1].clone() };
        assert!(AgentInboxEvent::project(entry("other"), Path::new("/p"), &mut hidden).is_none());
        assert!(AgentInboxEvent::project(entry("mine"), Path::new("/p"), &mut hidden).is_some());
        assert!(
            AgentInboxEvent::project(AgentEvent::Removed { id: "other".into() }, Path::new("/p"), &mut hidden)
                .is_none()
        );
        assert!(hidden.is_empty());
        assert_eq!(
            json,
            serde_json::json!([
                [1, {"request":{"type":"permission","id":4},"question":false,"open":true}],
                [2, {"request":{"type":"question","id":"q"},"question":true,"open":false}]
            ])
        );
    }
}
