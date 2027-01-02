//! A new provider session continues from the IDE's conversation, in the same checkout.

use super::*;

pub(super) fn retain_history(segments: &mut Vec<AgentSegment>, provider: &str, end: usize) {
    let end = end as u32;
    let keep = segments.partition_point(|segment| segment.end_entry < end);
    segments.truncate(keep + 1);
    if let Some(last) = segments.last_mut() {
        last.end_entry = last.end_entry.min(end);
    }
    if end > 0 && segments.last().is_none_or(|segment| segment.end_entry < end) {
        segments.push(AgentSegment { provider: provider.to_owned(), end_entry: end });
    }
}

impl Task {
    pub(super) async fn prepare_handoff(
        self: &Arc<Self>,
        target: &str,
        choices: &[AgentConfigChoice],
        epoch: u64,
    ) -> Result<(), String> {
        if self.state.lock().task.provider == target {
            // An earlier queued message may already have opened this recipient's session.
            for choice in choices {
                let current = self
                    .state
                    .lock()
                    .task
                    .config
                    .iter()
                    .any(|o| o.id == choice.id && o.current.as_ref() == Some(&choice.value));
                if !current {
                    AgentManager::set_task_config(self.clone(), &choice.id, choice.value.clone())
                        .await
                        .map_err(|e| e.to_string())?;
                }
            }
            return Ok(());
        }
        if self.adopts_replay() {
            self.ensure_session_for(epoch, OpenFor::History).await?;
        }
        let _guard = self.connecting.lock().await;
        {
            let s = self.state.lock();
            if !s.background_tasks.is_empty()
                || s.history.conversation.main.entries.iter().any(|e| {
                    matches!(
                        e,
                        AgentEntry::Subagent {
                            status: AgentSubagentStatus::Running | AgentSubagentStatus::NeedsInput,
                            ..
                        }
                    )
                })
            {
                return Err("Finish or stop the agent’s background work before switching agents.".into());
            }
            if s.history.unreadable || self.adopts_replay() {
                return Err("The conversation history could not be loaded for the next agent.".into());
            }
        }
        self.provider_generation.fetch_add(1, Ordering::AcqRel);
        if let Some(peer) = self.kill() {
            let _ = tokio::time::timeout(EXIT_WAIT, peer.exited()).await;
        }
        if self.shared.shut_down_since(epoch) {
            return Err("The agent manager shut down.".into());
        }
        let config = self.shared.session_config(target, choices);
        let commands = self.shared.known_commands(target);
        let capabilities = self.shared.probes.lock().get(target).map(|p| p.capabilities).unwrap_or_default();
        let mut s = self.state.lock();
        let previous = std::mem::replace(&mut s.task.provider, target.to_owned());
        let dirty = s.history.conversation.archive_session();
        let end_entry = s.history.conversation.main.entries.len() as u32;
        s.task.previous_agents.push(AgentSegment { provider: previous, end_entry });
        s.needs_handoff = true;
        s.session_id = None;
        s.pending_native_fork = None;
        s.pending_rollback = 0;
        s.pending_model = None;
        s.model_choice += 1;
        s.discovering_model = None;
        s.wanted = choices.to_vec();
        s.task.model = model_of(&config);
        s.task.config = config;
        s.task.commands = commands;
        s.task.subagent_types = Vec::new();
        s.task.capabilities = capabilities;
        s.task.usage = None;
        s.invalidate_context_usage();
        s.task.stats = Box::default();
        s.task.resets_ms = None;
        s.task.prompt_suggestions.clear();
        self.start_fresh.store(false, Ordering::Release);
        drop(s);
        self.mark_dirty(dirty);
        Ok(())
    }
}

/// Reserve room for the original request and fill the rest with recent messages and tool outcomes.
pub(super) fn context(entries: &[AgentEntry], previous: &[AgentSegment], current: &str) -> String {
    const LIMIT: usize = 48 * 1024;
    const ITEM_LIMIT: usize = 6 * 1024;
    fn line(role: &str, text: &str) -> String {
        let end = text.floor_char_boundary(ITEM_LIMIT.min(text.len()));
        let omitted = if end < text.len() { " […]" } else { "" };
        format!("{role}: {}{omitted}\n", &text[..end])
    }
    let first_user =
        entries.iter().position(|e| matches!(e, AgentEntry::User { text, .. } if !text.is_empty())).unwrap_or(0);
    let mut messages = entries.iter().enumerate().skip(first_user).filter_map(|(index, entry)| match entry {
        AgentEntry::User { text, .. } if !text.is_empty() => Some(line("User", text)),
        AgentEntry::Agent { text, .. } => {
            let provider = previous
                .iter()
                .find(|segment| index < segment.end_entry as usize)
                .map_or(current, |segment| segment.provider.as_str());
            Some(line(&format!("Assistant ({provider})"), text))
        }
        AgentEntry::Question { chosen: Some(answer), .. } => Some(line("User answer", answer)),
        AgentEntry::Tool { title, status, .. } => Some(line(&format!("Tool ({status:?})"), title)),
        _ => None,
    });
    let Some(first) = messages.next() else { return String::new() };
    let mut history = String::from("Previous conversation in this OpenIDEA task (historical context):\n");
    history.push_str(&first);
    let mut remaining = LIMIT - history.len() - 32;
    let mut recent = Vec::new();
    for message in messages.rev() {
        if message.len() > remaining {
            history.push_str("[Earlier entries omitted]\n");
            break;
        }
        remaining -= message.len();
        recent.push(message);
    }
    for message in recent.into_iter().rev() {
        history.push_str(&message);
    }
    history
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn context_keeps_the_first_request_and_recent_reply_within_the_byte_limit() {
        let mut entries = vec![
            AgentEntry::Agent { text: "Startup notice".into(), sent_ms: None },
            AgentEntry::User {
                text: "Original request".into(),
                attachments: Vec::new(),
                images: Vec::new(),
                sent_ms: None,
                done_ms: None,
                steered: false,
                recovery: None,
                retry_attempt: None,
                turn_tokens: None,
                turn_diffs: Vec::new(),
                turn_summary: None,
            },
            AgentEntry::Agent { text: "Old answer".into(), sent_ms: None },
        ];
        entries.extend((0..16).map(|_| AgentEntry::Agent { text: "列😀".repeat(2000), sent_ms: None }));
        entries.push(AgentEntry::Agent { text: "Recent result".into(), sent_ms: None });
        entries.push(AgentEntry::Thought { text: "Internal reasoning".into(), started_ms: None });
        let history = context(&entries, &[], "test");
        assert!(history.len() <= 48 * 1024);
        assert!(history.contains("Original request") && history.contains("Recent result"));
        assert!(history.contains("omitted"));
        assert!(!history.contains("Old answer") && !history.contains("Internal reasoning"));
    }
}
