//! Folds ACP `session/update` notifications into a task's entries.

use crate::model::{
    AgentCompaction, AgentEntry, AgentImage, AgentPlanItem, AgentSubagentStatus, AgentTokens, AgentToolAttribution,
    AgentToolCategory, AgentToolDiff, AgentToolStatus, AttributionConfidence,
};
use ide_core::IpcPath;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// Tool output kept per call; longer output keeps its tail.
const MAX_OUTPUT: usize = 64 * 1024;

/// Image files a read tool names that are shown when it reports none itself.
const MAX_READ_IMAGES: usize = 4;

#[derive(Default)]
pub(crate) struct Timeline {
    pub entries: Vec<AgentEntry>,
    tools: HashMap<String, usize>,
    plan: Option<usize>,
    /// Subagent cards, by the subagent's session id.
    cards: HashMap<String, usize>,
    /// Cursor can replay a launch tool before or after the card that replaces it.
    launch_tools: HashMap<String, usize>,
    /// Session messages, by message id.
    messages: HashMap<String, usize>,
    /// The next agent text starts an entry of its own (see [`Timeline::seal`]).
    sealed: bool,
}

/// What a `session/update` changed in the timeline.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Applied {
    /// Indices of the entries added or changed.
    pub changed: Vec<usize>,
}

impl Timeline {
    pub fn from_entries(entries: Vec<AgentEntry>) -> Self {
        let mut t = Self { entries, ..Self::default() };
        for (i, e) in t.entries.iter().enumerate() {
            match e {
                AgentEntry::Tool { id, .. } => {
                    t.tools.insert(id.clone(), i);
                }
                AgentEntry::Plan { .. } => t.plan = Some(i),
                AgentEntry::Subagent { id, .. } => {
                    t.cards.insert(id.clone(), i);
                }
                _ => {}
            }
        }
        t
    }

    /// Agent-local identifiers and plans from earlier providers cannot be updated by this session.
    pub(crate) fn isolate_session(&mut self, start: usize) {
        self.tools.retain(|_, index| *index >= start);
        self.cards.retain(|_, index| *index >= start);
        self.launch_tools.retain(|_, index| *index >= start);
        self.messages.retain(|_, index| *index >= start);
        self.plan = self.plan.filter(|index| *index >= start);
    }

    pub fn archive_cards(&mut self) {
        self.cards.clear();
        self.launch_tools.clear();
    }

    pub fn truncate(&mut self, len: usize) {
        self.entries.truncate(len);
        self.launch_tools.retain(|_, index| *index < len);
        *self = Self {
            launch_tools: std::mem::take(&mut self.launch_tools),
            ..Self::from_entries(std::mem::take(&mut self.entries))
        };
    }

    pub fn push(&mut self, entry: AgentEntry) -> usize {
        self.entries.push(entry);
        self.entries.len() - 1
    }

    /// Replaces the card of a subagent, or adds it when this timeline has none yet.
    pub fn upsert_subagent_card(&mut self, entry: AgentEntry) {
        let AgentEntry::Subagent { id, .. } = &entry else { return };
        if let Some(&index) = self.cards.get(id) {
            self.entries[index] = entry;
            return;
        }
        let id = id.clone();
        let index = self.push(entry);
        self.cards.insert(id, index);
    }

    /// Applies one `session/update` `update` object, stamping new entries with the current clock.
    #[cfg(test)]
    pub fn apply(&mut self, update: &Value) -> Applied {
        self.apply_at(update, Some(crate::now_ms()))
    }

    /// Applies one `session/update` `update` object, stamping new text/reasoning entries with `stamp_ms`
    /// (`None` while adopting replayed history so old messages aren't stamped with "now").
    pub fn apply_at(&mut self, update: &Value, stamp_ms: Option<f64>) -> Applied {
        let mut out = Applied::default();
        let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or_default();
        match kind {
            "user_question" => {
                let id = str_field(update, "id");
                let Ok(questions) = serde_json::from_value::<Vec<crate::model::AgentQuestion>>(
                    update.get("questions").cloned().unwrap_or(Value::Null),
                ) else {
                    return out;
                };
                if id.is_empty()
                    || questions.is_empty()
                    || self.entries.iter().any(|e| matches!(e, AgentEntry::Question { id: known, .. } if known == &id))
                {
                    return out;
                }
                let index =
                    self.push(AgentEntry::Question { id, title: str_field(update, "title"), questions, chosen: None });
                out.changed.push(index);
            }
            "agent_message_chunk" | "agent_thought_chunk" => {
                let Some(text) = content_text(update.get("content")) else { return out };
                out.changed.push(self.append_text(kind == "agent_thought_chunk", &text, stamp_ms));
            }
            "tool_call" => {
                let id = str_field(update, "toolCallId");
                if self.launch_tools.contains_key(&id) {
                    return out;
                }
                // A compaction first heard of when it was over: nobody saw it start.
                let unseen = compaction_meta(update).is_some()
                    && matches!(
                        tool_status(update.get("status")),
                        Some(AgentToolStatus::Completed | AgentToolStatus::Failed)
                    );
                let entry = AgentEntry::Tool {
                    id: id.clone(),
                    title: str_field(update, "title"),
                    kind: update.get("kind").and_then(Value::as_str).unwrap_or("other").to_owned(),
                    status: tool_status(update.get("status")).unwrap_or(AgentToolStatus::Pending),
                    locations: locations(update.get("locations")),
                    output: None,
                    images: Vec::new(),
                    diffs: Vec::new(),
                    started_ms: (!unseen).then(crate::now_ms),
                    ended_ms: None,
                    command: None,
                    raw_command: None,
                    description: None,
                    attribution: None,
                    compaction: None,
                };
                let index = match self.tools.get(&id) {
                    Some(&i) => {
                        self.entries[i] = entry;
                        i
                    }
                    None => {
                        let i = self.push(entry);
                        self.tools.insert(id, i);
                        i
                    }
                };
                Self::merge_tool(&mut self.entries[index], update);
                out.changed.push(index);
            }
            "tool_call_update" => {
                let Some(&index) = self.tools.get(&str_field(update, "toolCallId")) else { return out };
                Self::merge_tool(&mut self.entries[index], update);
                out.changed.push(index);
            }
            "plan" => {
                let items = update
                    .get("entries")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .map(|e| AgentPlanItem { content: str_field(e, "content"), status: str_field(e, "status") })
                            .collect()
                    })
                    .unwrap_or_default();
                let explanation = update
                    .get("explanation")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let entry = AgentEntry::Plan { items, explanation };
                let index = match self.plan {
                    Some(i) => {
                        self.entries[i] = entry;
                        i
                    }
                    None => self.push(entry),
                };
                self.plan = Some(index);
                out.changed.push(index);
            }
            "notice" => {
                let entry = AgentEntry::Notice {
                    title: str_field(update, "title"),
                    description: str_field(update, "description"),
                    severity: {
                        let s = str_field(update, "severity");
                        if s.is_empty() { "info".to_owned() } else { s }
                    },
                    meta: update.get("_meta").filter(|m| m.is_object()).cloned(),
                };
                out.changed.push(self.push(entry));
            }
            // A user message steered into the running turn from outside it (jcode's peer
            // messages): appended as the entry the turn's history replay shows it as.
            "user_message_chunk" => {
                let content = update.get("content");
                let image = content.and_then(crate::images::from_content);
                let text = if image.is_some() { String::new() } else { content_text(content).unwrap_or_default() };
                if text.is_empty() && image.is_none() {
                    return out;
                }
                let index = match self.entries.last_mut() {
                    // The chunks of one message arrive in a row.
                    Some(AgentEntry::User { text: shown, images, .. }) => {
                        shown.push_str(&text);
                        images.extend(image);
                        self.entries.len() - 1
                    }
                    _ => self.push(AgentEntry::User {
                        text,
                        attachments: Vec::new(),
                        images: image.into_iter().collect(),
                        sent_ms: Some(crate::now_ms()),
                        done_ms: None,
                        steered: true,
                        recovery: None,
                        retry_attempt: None,
                        turn_tokens: None,
                        turn_diffs: Vec::new(),
                        turn_summary: None,
                    }),
                };
                out.changed.push(index);
            }
            _ => {}
        }
        out
    }

    /// A prompt is being sent: text the agent sent before it (a startup notice) is not the
    /// start of the reply, so the reply's text gets an entry of its own.
    pub fn seal(&mut self) {
        self.sealed = true;
    }

    fn append_text(&mut self, thought: bool, text: &str, stamp_ms: Option<f64>) -> usize {
        let sealed = std::mem::take(&mut self.sealed);
        match self.entries.last_mut() {
            Some(AgentEntry::Agent { text: t, .. }) if !thought && !sealed => t.push_str(text),
            Some(AgentEntry::Thought { text: t, .. }) if thought && !sealed => t.push_str(text),
            _ => {
                let text = text.to_owned();
                return self.push(if thought {
                    AgentEntry::Thought { text, started_ms: stamp_ms }
                } else {
                    AgentEntry::Agent { text, sent_ms: stamp_ms }
                });
            }
        }
        self.entries.len() - 1
    }

    pub(crate) fn merge_tool(entry: &mut AgentEntry, update: &Value) {
        let AgentEntry::Tool {
            title,
            kind,
            status,
            locations: locs,
            output,
            images,
            diffs,
            started_ms,
            ended_ms,
            command,
            raw_command,
            description,
            attribution,
            compaction,
            ..
        } = entry
        else {
            return;
        };
        if let Some(t) = update.get("title").and_then(Value::as_str) {
            *title = t.to_owned();
        }
        if let Some(k) = update.get("kind").and_then(Value::as_str) {
            *kind = k.to_owned();
        }
        // Providers that report the generic `other` kind (DeepSeek Harness sends the tool
        // name as the title and nothing else) carry the real shape only in `rawInput`;
        // classify the call from it instead of leaving the row unnamed and unclickable.
        if *kind == "other" {
            let raw = update.get("rawInput");
            let field = |key: &str| {
                raw.and_then(|r| r.get(key)).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
            };
            let file = field("file_path");
            let command = field("command").or_else(|| field("cmd"));
            let pattern = field("pattern");
            // A call that also carries new text writes the file rather than reading it.
            let writes = ["content", "new_string", "old_string", "edits"]
                .iter()
                .any(|key| raw.and_then(|r| r.get(*key)).is_some());
            if let Some(file) = file {
                *kind = if writes { "edit" } else { "read" }.into();
                let path = crate::tool_diff::agent_path(file);
                if !locs.contains(&path) {
                    locs.push(path);
                }
                if is_bare_tool_name(title) {
                    *title = file.rsplit(['/', '\\']).next().unwrap_or(file).to_owned();
                }
            } else if command.is_some() {
                *kind = "execute".into();
            } else if let Some(pattern) = pattern {
                *kind = "search".into();
                if is_bare_tool_name(title) {
                    *title = pattern.to_owned();
                }
            }
        }
        if let Some(s) = tool_status(update.get("status")) {
            *status = s;
            if matches!(s, AgentToolStatus::Completed | AgentToolStatus::Failed) && ended_ms.is_none() {
                *ended_ms = Some(crate::now_ms());
            }
        }
        if let Some(meta) = compaction_meta(update) {
            let tokens = |key: &str| {
                meta.get(key).and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok()).filter(|n| *n > 0)
            };
            let known = compaction.get_or_insert_with(Box::<AgentCompaction>::default);
            known.pre_tokens = tokens("preTokens").or(known.pre_tokens);
            known.post_tokens = tokens("postTokens").or(known.post_tokens);
            if update.get("status").is_some() {
                known.stopped = meta.get("stopped").and_then(Value::as_bool) == Some(true);
            }
            if update.get("status").and_then(Value::as_str) == Some("completed") {
                // Its completion can come after the turn it was thought to be cut off with.
                let now = crate::now_ms();
                *ended_ms = Some(now);
                if started_ms.is_none() {
                    *started_ms = meta.get("durationMs").and_then(Value::as_f64).map(|took| now - took);
                }
            }
        }
        let purpose = update
            .pointer("/rawInput/description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|d| kind == "execute" && !d.is_empty());
        if let Some(purpose) = purpose {
            *description = Some(purpose.to_owned());
        }
        if let Some(raw) = update.pointer("/rawInput/command").or_else(|| update.pointer("/rawInput/cmd"))
            && let Some(cmd) = crate::security::command_from_value(raw)
        {
            *raw_command = Some(Box::new(cmd.clone()));
            *command = Some(crate::shell_script(&cmd).unwrap_or(cmd));
        }
        if update.get("locations").is_some_and(Value::is_array) {
            *locs = locations(update.get("locations"));
        }
        let mut raw_text_bytes: Option<u32> = None;
        if let Some(content) = update.get("content").and_then(Value::as_array) {
            // Claude ACP v1 repeats the Bash input description as a pending text result.
            let echoes_purpose = purpose.is_some()
                && matches!(status, AgentToolStatus::Pending | AgentToolStatus::Running)
                && update.pointer("/_meta/claudeCode/toolName").and_then(Value::as_str) == Some("Bash")
                && matches!(content.as_slice(), [item] if item.pointer("/content/text").and_then(Value::as_str).map(str::trim) == purpose);
            let slice = if echoes_purpose { &[] } else { content.as_slice() };
            raw_text_bytes = merge_content(slice, output, images, diffs);
        }
        if let Some(explicit) = parse_explicit_attribution(update) {
            let prev_wait = attribution.as_ref().and_then(|a| a.permission_wait_ms);
            let prev_bytes = attribution.as_ref().and_then(|a| a.result_bytes);
            let mut next = explicit;
            if next.permission_wait_ms.is_none() {
                next.permission_wait_ms = prev_wait;
            }
            if next.result_bytes.is_none() {
                next.result_bytes = raw_text_bytes.or(prev_bytes);
            }
            *attribution = Some(Box::new(next));
        } else {
            let existing = attribution.get_or_insert_with(|| Box::new(infer_tool_attribution(title, kind, update)));
            if let Some(bytes) = raw_text_bytes {
                existing.result_bytes = Some(bytes);
            } else if existing.result_bytes.is_none()
                && let Some(out) = output.as_deref()
            {
                existing.result_bytes = Some(u32::try_from(out.len()).unwrap_or(u32::MAX));
            }
        }
        // Agents that only name the image a read tool opened (Cursor): show the file itself.
        if *status == AgentToolStatus::Completed && kind == "read" && images.is_empty() {
            images.extend(
                locs.iter()
                    .filter(|p| p.0.is_absolute())
                    .take(MAX_READ_IMAGES)
                    .filter_map(|p| crate::images::from_file(&p.0)),
            );
        }
    }

    /// The card of subagent `id`, when this timeline is the one showing it.
    pub fn subagent_card(&self, id: &str) -> Option<&AgentEntry> {
        self.entries.get(*self.cards.get(id)?)
    }

    /// Adds or updates the card of subagent `id` from its `subagent_update`; returns the
    /// card's index and whether the subagent stopped or resumed working, respectively.
    pub fn subagent(&mut self, id: &str, update: &Value, now: f64) -> (usize, bool, bool) {
        let existing = self.cards.get(id).copied();
        let announce = is_announcement(update);
        let index = match existing {
            Some(i) => i,
            None => {
                let card = AgentEntry::Subagent {
                    id: id.to_owned(),
                    title: None,
                    description: None,
                    status: AgentSubagentStatus::Running,
                    error: None,
                    prompt: None,
                    reply: None,
                    tools: 0,
                    activity: None,
                    model: None,
                    context: None,
                    started_ms: now,
                    ended_ms: None,
                    cancellable: false,
                };
                let launch = update
                    .pointer("/_meta/cursor/toolCallId")
                    .and_then(Value::as_str)
                    .filter(|call| announce && !call.trim().is_empty());
                // Windows already address later entries by index.
                let i = if let Some(index) = launch.and_then(|call| self.tools.remove(call)) {
                    self.entries[index] = card;
                    index
                } else {
                    self.push(card)
                };
                if let Some(call) = launch {
                    self.launch_tools.insert(call.to_owned(), i);
                }
                self.cards.insert(id.to_owned(), i);
                i
            }
        };
        let AgentEntry::Subagent { title, description, status, error, ended_ms, cancellable, model, context, .. } =
            &mut self.entries[index]
        else {
            return (index, false, false);
        };
        // A replayed announcement may supply missing details after the child has stopped.
        if announce && existing.is_some() {
            for (field, key) in [(title, "title"), (description, "description")] {
                if field.as_deref().is_none_or(str::is_empty)
                    && let Some(value) = update[key].as_str().filter(|v| !v.is_empty())
                {
                    *field = Some(value.to_owned());
                }
            }
            return (index, false, false);
        }
        // Patch semantics: an omitted field is unchanged, `null` clears it.
        if let Some(v) = update.get("title") {
            *title = v.as_str().map(str::to_owned);
        }
        if let Some(v) = update.get("description") {
            *description = v.as_str().map(str::to_owned);
        }
        if let Some(v) = update.get("capabilities") {
            *cancellable = v.get("cancel").is_some_and(Value::is_object);
        }
        if let Some(v) = update.get("model") {
            *model = v.as_str().map(str::to_owned);
        }
        if let Some(v) = update.get("context") {
            *context = if v.is_null() {
                None
            } else {
                match serde_json::from_value(v.clone()) {
                    Ok(parsed) => Some(parsed),
                    // 1.1 Keep the last known context when the agent sends a malformed one.
                    Err(error) => {
                        tracing::warn!("subagent {id}: ignoring malformed context {v}: {error}");
                        *context
                    }
                }
            };
        }
        let mut stopped = false;
        let mut resumed = false;
        if let Some((next, message)) = update.get("state").and_then(subagent_status) {
            let working = matches!(next, AgentSubagentStatus::Running | AgentSubagentStatus::NeedsInput);
            resumed = working && ended_ms.is_some();
            stopped = !working && ended_ms.is_none();
            *ended_ms = if working { None } else { ended_ms.or(Some(now)) };
            *status = next;
            *error = message;
        }
        (index, stopped, resumed)
    }

    /// Sets (or with `append`, extends) what subagent `id` was asked or answered, on its card.
    pub fn card_message(&mut self, id: &str, reply: bool, text: &str, append: bool) -> Option<usize> {
        let &index = self.cards.get(id)?;
        let AgentEntry::Subagent { prompt, reply: answer, .. } = &mut self.entries[index] else { return None };
        let field = if reply { answer } else { prompt };
        match field {
            Some(t) if append => t.push_str(text),
            _ => *field = Some(text.to_owned()),
        }
        Some(index)
    }

    /// Adds, replaces or (with `append`) extends session message `id`.
    pub fn message(&mut self, id: &str, incoming: bool, text: &str, append: bool) -> usize {
        if let Some(&i) = self.messages.get(id)
            && let AgentEntry::Message { text: t, .. } = &mut self.entries[i]
        {
            if append {
                t.push_str(text);
            } else {
                *t = text.to_owned();
            }
            return i;
        }
        let i = self.push(AgentEntry::Message { incoming, text: text.to_owned() });
        self.messages.insert(id.to_owned(), i);
        i
    }

    /// Updates subagent `id`'s card with what its own timeline `of` shows: how many tool
    /// calls it made and its latest one. Returns the card's index when it changed.
    pub fn card_activity(&mut self, id: &str, of: &Timeline) -> Option<usize> {
        let &index = self.cards.get(id)?;
        let AgentEntry::Subagent { tools, activity, .. } = &mut self.entries[index] else { return None };
        let (count, latest) = of.tool_activity();
        if *tools == count && *activity == latest {
            return None;
        }
        *tools = count;
        *activity = latest;
        Some(index)
    }

    pub fn tool_activity(&self) -> (u32, Option<String>) {
        let calls = self.entries.iter().filter_map(|e| match e {
            AgentEntry::Tool { title, kind, .. } => Some(if title.is_empty() { kind } else { title }),
            _ => None,
        });
        let count = calls.clone().count() as u32;
        let latest = calls.clone().next_back().cloned();
        (count, latest)
    }

    /// Marks the subagents still working as stopped (their agent is gone).
    pub fn stop_subagents(&mut self, now: f64) -> Vec<usize> {
        let mut changed = Vec::new();
        for (i, e) in self.entries.iter_mut().enumerate() {
            if let AgentEntry::Subagent { status, ended_ms, .. } = e
                && matches!(status, AgentSubagentStatus::Running | AgentSubagentStatus::NeedsInput)
            {
                *status = AgentSubagentStatus::Cancelled;
                *ended_ms = Some(now);
                changed.push(i);
            }
        }
        changed
    }

    /// Records approval wait duration on tool call `tool_call_id` when present.
    pub fn record_permission_wait(&mut self, tool_call_id: &str, wait_ms: u32) -> Option<usize> {
        let &index = self.tools.get(tool_call_id)?;
        let AgentEntry::Tool { title, kind, attribution, .. } = &mut self.entries[index] else {
            return None;
        };
        let attr = attribution.get_or_insert_with(|| Box::new(infer_tool_attribution(title, kind, &Value::Null)));
        attr.permission_wait_ms = Some(attr.permission_wait_ms.unwrap_or(0).saturating_add(wait_ms));
        Some(index)
    }

    /// Records the finished turn's reported token counts onto the active non-steered User entry.
    pub fn record_turn_tokens(&mut self, tokens: AgentTokens) -> Option<usize> {
        let index = self.entries.iter().rposition(|e| matches!(e, AgentEntry::User { steered: false, .. }))?;
        if let AgentEntry::User { turn_tokens, .. } = &mut self.entries[index] {
            *turn_tokens = Some(tokens);
            return Some(index);
        }
        None
    }

    pub fn last_turn_tokens(&self) -> Option<AgentTokens> {
        self.entries.iter().rev().find_map(|e| match e {
            AgentEntry::User { steered: false, turn_tokens, .. } => Some(turn_tokens.clone()),
            _ => None,
        })?
    }

    /// Adds `used` to the counts of the turn it belongs to: the last one, also for what the
    /// agent does on its own after it. Returns the turn's entry and its new counts.
    pub fn add_turn_tokens(&mut self, used: &AgentTokens) -> Option<(usize, AgentTokens)> {
        self.entries.iter_mut().enumerate().rev().find_map(|(index, e)| match e {
            AgentEntry::User { steered: false, turn_tokens, .. } => {
                let tokens = turn_tokens.get_or_insert_default();
                tokens.add(used);
                Some((index, tokens.clone()))
            }
            _ => None,
        })
    }

    /// Settles what an ended turn left open: running tools and pending permissions (but the
    /// requests in `open`), and records when the turn ended (`done`) on the message that started it.
    pub fn end_turn(&mut self, done: Option<f64>, open: &HashSet<u32>) -> Vec<usize> {
        let mut changed = Vec::new();
        // A steered message rides along in a running turn; the one that started it owns its end.
        let started = self.entries.iter().rposition(|e| matches!(e, AgentEntry::User { steered: false, .. }));
        for (i, e) in self.entries.iter_mut().enumerate() {
            match e {
                AgentEntry::User { done_ms, .. } if Some(i) == started && done.is_some() && done_ms.is_none() => {
                    *done_ms = done;
                    changed.push(i);
                }
                AgentEntry::Tool { status, compaction, .. }
                    if matches!(status, AgentToolStatus::Pending | AgentToolStatus::Running) =>
                {
                    *status = AgentToolStatus::Failed;
                    if let Some(compaction) = compaction {
                        compaction.stopped = true;
                    }
                    changed.push(i);
                }
                AgentEntry::Permission { id, chosen, .. } if chosen.is_none() && !open.contains(id) => {
                    *chosen = Some("Cancelled".into());
                    changed.push(i);
                }
                _ => {}
            }
        }
        changed
    }
}

fn str_field(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

pub(crate) fn is_announcement(update: &Value) -> bool {
    update.pointer("/_meta/openidea/announce").and_then(Value::as_bool) == Some(true)
}

/// The status a subagent `state` reports, with its error message; `None` for an unknown state.
fn subagent_status(state: &Value) -> Option<(AgentSubagentStatus, Option<String>)> {
    Some(match state.get("state")?.as_str()? {
        "running" => (AgentSubagentStatus::Running, None),
        "requires_action" => (AgentSubagentStatus::NeedsInput, None),
        "idle" => match state.get("stopReason").and_then(Value::as_str) {
            Some("cancelled") => (AgentSubagentStatus::Cancelled, None),
            Some("error") => (
                AgentSubagentStatus::Failed,
                state.pointer("/error/message").and_then(Value::as_str).map(str::to_owned),
            ),
            _ => (AgentSubagentStatus::Done, None),
        },
        _ => return None,
    })
}

/// Replaces a tool's output, diffs and images with `content`: an update's `content` replaces the
/// whole array, so what it leaves out is gone. Returns the pre-truncation text byte length when text
/// was present.
fn merge_content(
    content: &[Value],
    output: &mut Option<String>,
    images: &mut Vec<AgentImage>,
    diffs: &mut Vec<AgentToolDiff>,
) -> Option<u32> {
    let mut text = String::new();
    let mut new_diffs = Vec::new();
    let mut budget = crate::tool_diff::PreviewBudget::default();
    let mut new_images = Vec::new();
    for item in content {
        match item.get("type").and_then(Value::as_str) {
            Some("content") => {
                let content = item.get("content");
                if let Some(image) = content.and_then(crate::images::from_content) {
                    new_images.push(image);
                } else if let Some(t) = content_text(content) {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(&t);
                }
            }
            Some("diff") => new_diffs.push(budget.diff(item)),
            _ => {}
        }
    }
    // The command a call announced (`$ cmd`) stays above the result that replaces it.
    let command = output.as_deref().and_then(|o| o.lines().next()).filter(|l| l.starts_with("$ "));
    if let Some(command) = command.filter(|c| !text.starts_with(c)) {
        text = if text.is_empty() { command.to_owned() } else { format!("{command}\n{text}") };
    }
    let bytes = (!text.is_empty()).then(|| u32::try_from(text.len()).unwrap_or(u32::MAX));
    *output = (!text.is_empty()).then(|| tail(text));
    *diffs = new_diffs;
    *images = new_images;
    bytes
}

/// What an update says of the compaction its call stands for; present (even empty) on every
/// such call.
fn compaction_meta(update: &Value) -> Option<&Value> {
    update.pointer("/_meta/openidea/compaction").filter(|m| m.is_object())
}

fn parse_explicit_attribution(update: &Value) -> Option<AgentToolAttribution> {
    let raw = update.pointer("/_meta/openidea/attribution")?;
    serde_json::from_value::<AgentToolAttribution>(raw.clone()).ok()
}

/// Best-effort fallback attribution for external ACP adapters that do not emit
/// `_meta.openidea.attribution`. Marks heuristic server/tool parses as `Inferred`.
fn infer_tool_attribution(title: &str, kind: &str, update: &Value) -> AgentToolAttribution {
    if let Some(claude_name) = update.pointer("/_meta/claudeCode/toolName").and_then(Value::as_str) {
        if let Some((server, tool)) = claude_name.strip_prefix("mcp__").and_then(|r| r.split_once("__")) {
            return AgentToolAttribution {
                raw_name: claude_name.to_owned(),
                category: AgentToolCategory::Mcp,
                mcp_server: Some(server.to_owned()),
                mcp_tool: Some(tool.to_owned()),
                confidence: AttributionConfidence::Observed,
                ..Default::default()
            };
        }
        if claude_name == "Skill" {
            return AgentToolAttribution {
                raw_name: claude_name.to_owned(),
                category: AgentToolCategory::Skill,
                skill_name: update
                    .pointer("/rawInput/skill")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| title.strip_prefix("Load skill: ").map(str::to_owned)),
                confidence: AttributionConfidence::Observed,
                ..Default::default()
            };
        }
    }
    if let Some((server, tool)) = title.strip_prefix("mcp__").and_then(|r| r.split_once("__")) {
        return AgentToolAttribution {
            raw_name: title.to_owned(),
            category: AgentToolCategory::Mcp,
            mcp_server: Some(server.to_owned()),
            mcp_tool: Some(tool.to_owned()),
            confidence: AttributionConfidence::Inferred,
            ..Default::default()
        };
    }
    if let Some(skill) = title.strip_prefix("Load skill: ").map(str::trim).filter(|s| !s.is_empty()) {
        return AgentToolAttribution {
            raw_name: "Skill".into(),
            category: AgentToolCategory::Skill,
            skill_name: Some(skill.to_owned()),
            confidence: AttributionConfidence::Inferred,
            ..Default::default()
        };
    }
    if kind == "other"
        && let Some((server, tool)) = title.split_once(": ")
        && !server.is_empty()
        && !tool.is_empty()
        && !server.contains(' ')
        && !tool.contains(' ')
    {
        return AgentToolAttribution {
            raw_name: format!("mcp__{server}__{tool}"),
            category: AgentToolCategory::Mcp,
            mcp_server: Some(server.to_owned()),
            mcp_tool: Some(tool.to_owned()),
            confidence: AttributionConfidence::Inferred,
            ..Default::default()
        };
    }
    let category = match kind {
        "read" | "edit" | "execute" | "search" | "fetch" | "switch_mode" => AgentToolCategory::Builtin,
        "think" => AgentToolCategory::Subagent,
        _ => AgentToolCategory::Other,
    };
    AgentToolAttribution {
        raw_name: if title.is_empty() { kind.to_owned() } else { title.to_owned() },
        category,
        confidence: AttributionConfidence::Inferred,
        ..Default::default()
    }
}

/// The text of a list of content blocks, one per line.
pub(crate) fn blocks_text(content: Option<&Value>) -> String {
    let blocks = content.and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    blocks.iter().filter_map(|b| content_text(Some(b))).collect::<Vec<_>>().join("\n")
}

pub(crate) fn content_text(content: Option<&Value>) -> Option<String> {
    let c = content?;
    match c.get("type").and_then(Value::as_str) {
        Some("text") => c.get("text").and_then(Value::as_str).map(str::to_owned),
        Some("resource_link") => c.get("uri").and_then(Value::as_str).map(str::to_owned),
        Some("resource") => c.pointer("/resource/text").and_then(Value::as_str).map(str::to_owned),
        _ => None,
    }
}

fn tool_status(v: Option<&Value>) -> Option<AgentToolStatus> {
    Some(match v?.as_str()? {
        "pending" => AgentToolStatus::Pending,
        "in_progress" => AgentToolStatus::Running,
        "completed" => AgentToolStatus::Completed,
        "failed" => AgentToolStatus::Failed,
        _ => return None,
    })
}

fn locations(v: Option<&Value>) -> Vec<IpcPath> {
    v.and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|l| l.get("path")?.as_str()).map(crate::tool_diff::agent_path).collect())
        .unwrap_or_default()
}

/// A lowercase single word like `read`, `glob` or `pwsh` is the tool's name, not a title
/// a user can act on; a real title has other shapes.
fn is_bare_tool_name(title: &str) -> bool {
    !title.is_empty() && title.chars().all(|c| c.is_ascii_lowercase())
}

fn tail(mut text: String) -> String {
    if text.len() > MAX_OUTPUT {
        let mut cut = text.len() - MAX_OUTPUT;
        while !text.is_char_boundary(cut) {
            cut += 1;
        }
        text.replace_range(..cut, "…");
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{AgentImage, AgentSubagentContext};
    use serde_json::json;

    #[test]
    fn subagent_updates_patch_model_and_context_and_keep_the_last_on_malformed_input() {
        let mut t = Timeline::default();
        let card = |t: &Timeline| match &t.entries[0] {
            AgentEntry::Subagent { model, context, .. } => (model.clone(), *context),
            _ => panic!(),
        };
        t.subagent(
            "child",
            &json!({"sessionUpdate": "subagent_update", "sessionId": "child",
                "model": "claude-sonnet-5-5", "context": {"used": 100, "size": 200_000}}),
            1.0,
        );
        assert_eq!(
            card(&t),
            (Some("claude-sonnet-5-5".into()), Some(AgentSubagentContext { used: 100, size: Some(200_000) }))
        );
        t.subagent(
            "child",
            &json!({"sessionUpdate": "subagent_update", "sessionId": "child", "context": {"used": 150}}),
            1.0,
        );
        assert_eq!(card(&t).1, Some(AgentSubagentContext { used: 150, size: None }));
        t.subagent(
            "child",
            &json!({"sessionUpdate": "subagent_update", "sessionId": "child", "context": {"used": "broken"}}),
            1.0,
        );
        assert_eq!(card(&t).1, Some(AgentSubagentContext { used: 150, size: None }));
        t.subagent("child", &json!({"sessionUpdate": "subagent_update", "sessionId": "child", "context": null}), 1.0);
        assert_eq!(card(&t).1, None);
    }

    #[test]
    fn asynchronous_questions_survive_turn_end_restart_and_duplicate_notifications() {
        let mut t = Timeline::default();
        let update = json!({"sessionUpdate":"user_question","id":"call-1","title":"Which?",
            "questions":[{"answerKey":"q1","question":"Which?","options":[]}]});
        assert_eq!(t.apply(&update).changed, vec![0]);
        assert!(t.end_turn(None, &HashSet::new()).is_empty());
        assert!(matches!(&t.entries[0], AgentEntry::Question { chosen: None, .. }));
        let saved = serde_json::to_string(&t.entries).unwrap();
        let mut t = Timeline::from_entries(serde_json::from_str(&saved).unwrap());
        assert!(t.apply(&update).changed.is_empty());
        assert_eq!(t.entries.len(), 1);
        if let AgentEntry::Question { chosen, .. } = &mut t.entries[0] {
            *chosen = Some("One".into());
        }
        assert!(t.apply(&update).changed.is_empty());
        assert!(matches!(&t.entries[0], AgentEntry::Question { chosen: Some(answer), .. } if answer == "One"));
    }

    #[test]
    fn live_user_message_chunks_append_steered_user_entries() {
        let mut t = Timeline::default();
        t.push(AgentEntry::Agent { text: "working".into(), sent_ms: None });
        let chunk = |s: &str| json!({"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": s}});
        // Two chunks of one message make one steered user entry.
        assert_eq!(t.apply(&chunk("peer ")).changed, vec![1]);
        assert_eq!(t.apply(&chunk("report")).changed, vec![1]);
        // Empty content is not a message.
        assert!(t.apply(&json!({"sessionUpdate": "user_message_chunk"})).changed.is_empty());
        let AgentEntry::User { text, steered, sent_ms, .. } = &t.entries[1] else { panic!("{:?}", t.entries) };
        assert_eq!(text, "peer report");
        assert!(*steered, "a live chunk rides along in the running turn, it does not start one");
        assert!(sent_ms.is_some());
        // A chunk after another entry makes an entry of its own.
        t.apply(&json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "ok"}}));
        assert_eq!(t.apply(&chunk("next")).changed, vec![3]);
        assert!(matches!(&t.entries[3], AgentEntry::User { text, steered: true, .. } if text == "next"));
        // Chunks survive serialization, like the history replay shows them.
        let saved = serde_json::to_string(&t.entries).unwrap();
        assert_eq!(Timeline::from_entries(serde_json::from_str(&saved).unwrap()).entries, t.entries);
    }

    #[test]
    fn notice_updates_get_their_own_entries_and_unknown_kinds_stay_empty() {
        let mut t = Timeline::default();
        assert_eq!(t.apply(&json!({"sessionUpdate": "future_kind", "x": 1})).changed, Vec::<usize>::new());
        assert_eq!(t.apply(&json!({"sessionUpdate": "notice"})).changed, vec![0]);
        assert!(matches!(
            &t.entries[0],
            AgentEntry::Notice { title, description, severity, .. }
                if title.is_empty() && description.is_empty() && severity == "info"
        ));
        // A non-string field is not one: the entry keeps the defaults.
        assert_eq!(
            t.apply(&json!({"sessionUpdate": "notice", "title": 5, "description": {"nested": true}})).changed,
            vec![1]
        );
        assert!(matches!(
            &t.entries[1],
            AgentEntry::Notice { title, description, severity, .. }
                if title.is_empty() && description.is_empty() && severity == "info"
        ));
        // jcode's cache-miss and memory-injection notices keep their `_meta` payloads.
        let miss = json!({"sessionUpdate": "notice", "title": "KV cache miss", "severity": "warning",
            "description": "The cache missed 1200 tokens",
            "_meta": {"com.jcode/kvCacheMiss": {"reason": "edited file", "harness_caused": false,
                "missed_tokens": 1200, "expected_tokens": 1200, "read_tokens": 0}}});
        assert_eq!(t.apply(&miss).changed, vec![2]);
        let memory = json!({"sessionUpdate": "notice", "title": "Memory injected", "severity": "info",
            "description": "2 memories injected",
            "_meta": {"com.jcode/memoryInjection": {"count": 2, "prompt_chars": 900, "computed_age_ms": 50,
                "prompt": "...", "entries": [{"id": "m1", "scope": "project"}, {"id": "m2", "scope": "global"}]}}});
        assert_eq!(t.apply(&memory).changed, vec![3]);
        let entries = serde_json::to_string(&t.entries[2..]).unwrap();
        let parsed: Vec<AgentEntry> = serde_json::from_str(&entries).unwrap();
        assert!(parsed.iter().any(|e| matches!(e, AgentEntry::Notice { meta: Some(m), .. }
                if m.get("com.jcode/kvCacheMiss").and_then(|k| k.get("harness_caused")) == Some(&Value::Bool(false)))));
        assert!(parsed.iter().any(|e| matches!(e, AgentEntry::Notice { meta: Some(m), .. }
            if m.get("com.jcode/memoryInjection").and_then(|k| k.pointer("/entries/1/scope"))
                .and_then(Value::as_str) == Some("global"))));
        let saved = serde_json::to_string(&t.entries).unwrap();
        assert_eq!(Timeline::from_entries(serde_json::from_str(&saved).unwrap()).entries, t.entries);
    }

    #[test]
    fn an_execute_call_keeps_the_command_from_its_structured_input() {
        let mut t = Timeline::default();
        let command = |t: &Timeline, i: usize| match &t.entries[i] {
            AgentEntry::Tool { command, .. } => command.clone(),
            _ => panic!(),
        };
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "a", "title": "Run command", "kind": "execute",
            "rawInput": {"command": "python hello_world.py"}}));
        assert_eq!(command(&t, 0).as_deref(), Some("python hello_world.py"));
        // An argv array whose shell wraps the script, sent with a later update.
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "b", "title": "Run command", "kind": "execute"}));
        assert_eq!(command(&t, 1), None);
        t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "b",
            "rawInput": {"cmd": ["bash", "-lc", "cargo test -p ide-agent"]}}));
        assert_eq!(command(&t, 1).as_deref(), Some("cargo test -p ide-agent"));
        // One shell line, unwrapped as the permission card does.
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "c", "kind": "execute",
            "rawInput": {"command": "/bin/zsh -lc 'node hello.js'"}}));
        assert_eq!(command(&t, 2).as_deref(), Some("node hello.js"));
        // A later update without one keeps it; tasks saved before the field load without it.
        t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "c", "status": "completed"}));
        assert_eq!(command(&t, 2).as_deref(), Some("node hello.js"));
        let mut old = serde_json::to_value(&t.entries[2]).unwrap();
        old.as_object_mut().unwrap().remove("command");
        old.as_object_mut().unwrap().remove("rawCommand");
        old.as_object_mut().unwrap().remove("description");
        assert!(matches!(
            serde_json::from_value(old).unwrap(),
            AgentEntry::Tool { command: None, raw_command: None, description: None, .. }
        ));
    }

    #[test]
    fn a_powershell_command_is_unwrapped_for_display_and_its_raw_line_is_kept() {
        let mut t = Timeline::default();
        let raw = r#""C:\Program Files\PowerShell\7\pwsh.exe" -NoProfile -Command 'git status --short'"#;
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "p", "title": "git status --short",
            "kind": "execute", "rawInput": {"command": raw}}));
        let AgentEntry::Tool { command, raw_command, title, .. } = &t.entries[0] else { panic!() };
        assert_eq!(title, "git status --short");
        assert_eq!(command.as_deref(), Some("git status --short"));
        assert_eq!(raw_command.as_deref().map(String::as_str), Some(raw));
        // An ordinary command stays in both fields.
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "q", "title": "Run command",
            "kind": "execute", "rawInput": {"command": "git status --short"}}));
        let AgentEntry::Tool { command, raw_command, .. } = &t.entries[1] else { panic!() };
        assert_eq!(command.as_deref(), Some("git status --short"));
        assert_eq!(raw_command.as_deref().map(String::as_str), Some("git status --short"));
        // Tasks saved before `rawCommand` existed load it as absent.
        let mut old = serde_json::to_value(&t.entries[0]).unwrap();
        old.as_object_mut().unwrap().remove("rawCommand");
        assert!(matches!(
            serde_json::from_value::<AgentEntry>(old).unwrap(),
            AgentEntry::Tool { raw_command: None, .. }
        ));
    }

    #[test]
    fn an_other_kind_call_is_classified_from_its_structured_input() {
        let mut t = Timeline::default();
        // DeepSeek Harness: the tool name as the title, kind "other", the shape in rawInput.
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "call_1", "title": "read",
            "kind": "other", "rawInput": {"file_path": "hello.txt"}}));
        assert!(matches!(&t.entries[0], AgentEntry::Tool { title, kind, locations, .. }
            if title == "hello.txt" && kind == "read"
            && locations.iter().any(|l| l.0.ends_with("hello.txt"))));
        // A later update without rawInput keeps the classification.
        t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "call_1", "status": "completed"}));
        assert!(matches!(&t.entries[0], AgentEntry::Tool { kind, status, .. }
            if kind == "read" && *status == AgentToolStatus::Completed));

        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "call_2", "title": "pwsh", "kind": "other",
            "rawInput": {"command": "Get-Content hello.txt", "description": "Read hello.txt using Get-Content"}}));
        assert!(matches!(&t.entries[1], AgentEntry::Tool { kind, command: Some(c), description: Some(d), .. }
            if kind == "execute" && c.contains("Get-Content hello.txt") && d == "Read hello.txt using Get-Content"));

        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "call_3", "title": "glob", "kind": "other",
            "rawInput": {"pattern": "src/**/*.rs"}}));
        assert!(matches!(&t.entries[2], AgentEntry::Tool { title, kind, .. }
            if title == "src/**/*.rs" && kind == "search"));

        // An unrecognizable other call stays generic instead of being guessed at.
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "call_4", "title": "mcp__x__run",
            "kind": "other", "rawInput": {"args": [1]}}));
        assert!(matches!(&t.entries[3], AgentEntry::Tool { title, kind, locations, .. }
            if title == "mcp__x__run" && kind == "other" && locations.is_empty()));

        // A call that writes the file it names is an edit, not a read.
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "call_6", "title": "write",
            "kind": "other", "rawInput": {"file_path": "out.txt", "content": "hi"}}));
        assert!(matches!(&t.entries[4], AgentEntry::Tool { title, kind, .. }
            if title == "out.txt" && kind == "edit"));

        // A provider that titles its read call properly keeps its title.
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "call_5", "title": "Reading README",
            "kind": "other", "rawInput": {"file_path": "README.md"}}));
        assert!(matches!(&t.entries[5], AgentEntry::Tool { title, kind, .. }
            if title == "Reading README" && kind == "read"));
    }

    #[test]
    fn a_late_shell_description_survives_output_updates() {
        let mut t = Timeline::default();
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "a", "kind": "execute",
            "rawInput": {"command": "echo hello"}}));
        t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "a",
            "_meta": {"claudeCode": {"toolName": "Bash"}}, "rawInput": {"description": "Show greeting"},
            "content": [{"type": "content", "content": {"type": "text", "text": "Show greeting"}}]}));
        assert!(matches!(&t.entries[0], AgentEntry::Tool { description: Some(d), output: None, command: Some(c), .. }
            if d == "Show greeting" && c == "echo hello"));
        t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "a", "status": "completed",
            "content": [{"type": "content", "content": {"type": "text", "text": "hello"}}]}));
        assert!(matches!(&t.entries[0], AgentEntry::Tool { description: Some(d), output: Some(o), .. }
            if d == "Show greeting" && o == "hello"));
    }

    #[test]
    fn tool_images_survive_updates_text_truncation_and_serialization() {
        use base64::Engine;
        let mut t = Timeline::default();
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "preview", "title": "Render", "kind": "execute"}));
        let mut old = serde_json::to_value(&t.entries[0]).unwrap();
        old.as_object_mut().unwrap().remove("images");
        let legacy: AgentEntry = serde_json::from_value(old).unwrap();
        assert!(matches!(legacy, AgentEntry::Tool { images, .. } if images.is_empty()));
        let data = base64::engine::general_purpose::STANDARD.encode(vec![0; MAX_OUTPUT]);
        let update = json!({"sessionUpdate": "tool_call_update", "toolCallId": "preview", "content": [
            {"type": "content", "content": {"type": "text", "text": "x".repeat(MAX_OUTPUT + 100)}},
            {"type": "content", "content": {"type": "image", "mimeType": "image/png", "data": data}}
        ]});
        t.apply(&update);
        t.apply(&update);
        t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "preview", "status": "completed"}));
        let AgentEntry::Tool { images, output, status, .. } = &t.entries[0] else { panic!() };
        assert_eq!(images, &vec![AgentImage { mime_type: "image/png".into(), data, name: None, inline_number: None }]);
        assert!(output.as_ref().unwrap().len() < MAX_OUTPUT + 100);
        assert_eq!(*status, AgentToolStatus::Completed);
        let saved = serde_json::to_string(&t.entries[0]).unwrap();
        assert_eq!(serde_json::from_str::<AgentEntry>(&saved).unwrap(), t.entries[0]);
    }

    #[test]
    fn tool_images_come_from_linked_files_and_resource_blobs() {
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("out.png");
        std::fs::write(&png, b"\x89PNG\r\n").unwrap();
        let mut t = Timeline::default();
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "r", "title": "Read", "kind": "read"}));
        t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "r", "content": [
            {"type": "content", "content": {"type": "text", "text": "Read the image"}},
            {"type": "content", "content": {"type": "resource_link", "uri": crate::file_uri(&png), "name": "out.png"}},
            {"type": "content", "content": {"type": "resource", "resource": {"uri": "mem:1", "mimeType": "image/gif", "blob": "R0lG"}}}
        ]}));
        let AgentEntry::Tool { images, output, .. } = &t.entries[0] else { panic!() };
        let types: Vec<&str> = images.iter().map(|i| i.mime_type.as_str()).collect();
        assert_eq!(types, ["image/png", "image/gif"]);
        assert_eq!(output.as_deref(), Some("Read the image"));
    }

    #[test]
    fn a_completed_read_shows_the_image_file_it_names() {
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("icon.png");
        std::fs::write(&png, b"\x89PNG\r\n").unwrap();
        let text = dir.path().join("a.rs");
        std::fs::write(&text, b"fn main() {}").unwrap();
        let mut t = Timeline::default();
        for (id, path) in [("img", &png), ("src", &text)] {
            t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": "Read", "kind": "read",
                "locations": [{"path": path}]}));
        }
        let images = |t: &Timeline, i: usize| match &t.entries[i] {
            AgentEntry::Tool { images, .. } => images.len(),
            _ => panic!(),
        };
        assert_eq!(images(&t, 0), 0, "not before the read completes");
        for id in ["img", "src"] {
            t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": id, "status": "completed"}));
        }
        assert_eq!((images(&t, 0), images(&t, 1)), (1, 0));
    }

    #[test]
    fn chunks_merge_into_one_message_until_another_entry_comes() {
        let mut t = Timeline::default();
        let chunk = |s: &str| json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": s}});
        assert_eq!(t.apply(&chunk("Hel")).changed, vec![0]);
        assert_eq!(t.apply(&chunk("lo")).changed, vec![0]);
        t.apply(&json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "hmm"}}));
        t.apply(&chunk("again"));
        // Message and thought starts come from the clock: verify they are stamped, then compare the rest.
        let AgentEntry::Agent { sent_ms: first_sent, .. } = &mut t.entries[0] else { panic!("{:?}", t.entries) };
        assert!(first_sent.take().is_some());
        let AgentEntry::Thought { started_ms, .. } = &mut t.entries[1] else { panic!("{:?}", t.entries) };
        assert!(started_ms.take().is_some());
        let AgentEntry::Agent { sent_ms: second_sent, .. } = &mut t.entries[2] else { panic!("{:?}", t.entries) };
        assert!(second_sent.take().is_some());
        assert_eq!(
            t.entries,
            vec![
                AgentEntry::Agent { text: "Hello".into(), sent_ms: None },
                AgentEntry::Thought { text: "hmm".into(), started_ms: None },
                AgentEntry::Agent { text: "again".into(), sent_ms: None },
            ]
        );
    }

    #[test]
    fn agent_message_keeps_first_chunk_timestamp_and_replays_without_one() {
        let mut t = Timeline::default();
        let chunk = |s: &str| json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": s}});
        t.apply_at(&chunk("Part 1"), Some(1_000.0));
        t.apply_at(&chunk(" + Part 2"), Some(2_500.0));
        assert_eq!(t.entries, vec![AgentEntry::Agent { text: "Part 1 + Part 2".into(), sent_ms: Some(1_000.0) }]);

        let mut replayed = Timeline::default();
        replayed.apply_at(&chunk("Old history"), None);
        assert_eq!(replayed.entries, vec![AgentEntry::Agent { text: "Old history".into(), sent_ms: None }]);

        // Persisted entries saved before `sentMs` existed still deserialize cleanly.
        let legacy: AgentEntry = serde_json::from_value(json!({"type": "agent", "text": "legacy"})).unwrap();
        assert_eq!(legacy, AgentEntry::Agent { text: "legacy".into(), sent_ms: None });
    }

    #[test]
    fn tool_calls_update_in_place() {
        let mut t = Timeline::default();
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Edit a.rs", "kind": "edit",
            "status": "pending", "locations": [{"path": "/p/a.rs", "line": 3}]}));
        let applied = t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed",
        "content": [
            {"type": "diff", "path": "/p/a.rs", "oldText": "a\nb\n", "newText": "a\nB\nc\n"},
            {"type": "content", "content": {"type": "text", "text": "done"}}
        ]}));
        assert_eq!(applied.changed, vec![0]);
        let AgentEntry::Tool { status, diffs, output, locations, .. } = &t.entries[0] else { panic!() };
        assert_eq!(*status, AgentToolStatus::Completed);
        let [diff] = diffs.as_slice() else { panic!() };
        assert_eq!(diff.path, IpcPath("/p/a.rs".into()));
        assert_eq!((diff.added, diff.removed), (2, 1));
        assert_eq!(output.as_deref(), Some("done"));
        let preview = diff.preview.as_ref().unwrap();
        assert!(!preview.numbered);
        assert_eq!(preview.patch, "@@ -1,2 +1,3 @@\n a\n-b\n+B\n+c\n");
        assert_eq!(locations, &vec![IpcPath("/p/a.rs".into())]);
        // Unknown calls are ignored.
        assert!(t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "zz"})).changed.is_empty());
    }

    #[test]
    fn a_compaction_its_turn_leaves_running_is_stopped() {
        let mut t = Timeline::default();
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "k", "title": "Compact conversation",
            "status": "in_progress", "_meta": {"openidea": {"compaction": {}}}}));
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "r", "title": "Read", "status": "in_progress"}));
        t.end_turn(Some(1.0), &HashSet::new());
        assert!(matches!(&t.entries[0], AgentEntry::Tool { status: AgentToolStatus::Failed, compaction: Some(c), .. }
            if c.stopped));
        assert!(matches!(&t.entries[1], AgentEntry::Tool { compaction: None, .. }));
        // Conversations saved before compactions were told apart.
        let mut saved = serde_json::to_value(&t.entries[0]).unwrap();
        saved.as_object_mut().unwrap().remove("compaction");
        let entry: AgentEntry = serde_json::from_value(saved).unwrap();
        assert!(matches!(entry, AgentEntry::Tool { compaction: None, .. }));
    }

    #[test]
    fn an_update_with_content_replaces_all_of_the_calls_content() {
        let text = |t: &str| json!({"type": "content", "content": {"type": "text", "text": t}});
        let update = |id: &str, content: Value| json!({"sessionUpdate": "tool_call_update", "toolCallId": id, "content": content});
        let mut t = Timeline::default();
        // An edit announced with its diff that fails: the error replaces the diff.
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "e1", "title": "Edit a.txt", "kind": "edit",
            "status": "pending",
            "content": [{"type": "diff", "path": "/p/a.txt", "oldText": "one\n", "newText": "two\nthree\n"}]}));
        t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "e1", "status": "failed",
            "content": [text("old_string not found in a.txt")]}));
        let AgentEntry::Tool { diffs, output, .. } = &t.entries[0] else { panic!() };
        assert!(diffs.is_empty(), "{diffs:?}");
        assert_eq!(output.as_deref(), Some("old_string not found in a.txt"));
        // Text replaces images, and no content clears the output.
        let image =
            json!({"type": "content", "content": {"type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo="}});
        t.apply(&update("e1", json!([image])));
        t.apply(&update("e1", json!([text("done")])));
        let AgentEntry::Tool { images, output, .. } = &t.entries[0] else { panic!() };
        assert!(images.is_empty());
        assert_eq!(output.as_deref(), Some("done"));
        t.apply(&update("e1", json!([])));
        let AgentEntry::Tool { output, .. } = &t.entries[0] else { panic!() };
        assert_eq!(*output, None);
        // The command a call announced (`$ cmd`) stays above what replaces its output.
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "r1", "title": "Run make", "kind": "execute",
            "content": [text("$ make")]}));
        t.apply(&update("r1", json!([text("building")])));
        let AgentEntry::Tool { output, .. } = &t.entries[1] else { panic!() };
        assert_eq!(output.as_deref(), Some("$ make\nbuilding"));
        t.apply(&update("r1", json!([])));
        let AgentEntry::Tool { output, .. } = &t.entries[1] else { panic!() };
        assert_eq!(output.as_deref(), Some("$ make"));
    }

    #[test]
    fn plan_is_one_entry_and_end_turn_settles_open_items() {
        let mut t = Timeline::default();
        let plan =
            |s: &str| json!({"sessionUpdate": "plan", "entries": [{"content": "x", "priority": "high", "status": s}]});
        t.apply(&plan("pending"));
        t.push(AgentEntry::Agent { text: "between".into(), sent_ms: None });
        assert_eq!(t.apply(&plan("completed")).changed, vec![0]);
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "c", "title": "Run", "status": "in_progress"}));
        let permission = |id| AgentEntry::Permission {
            id,
            title: "Run?".into(),
            command: None,
            reason: None,
            options: vec![],
            questions: vec![],
            form: None,
            url_elicitation: None,
            chosen: None,
        };
        t.push(permission(1));
        // A request that stays open (a subagent's that works on) keeps its card.
        t.push(permission(2));
        assert_eq!(t.end_turn(None, &HashSet::from([2])), vec![2, 3]);
        assert!(matches!(t.entries[4], AgentEntry::Permission { chosen: None, .. }));
        let again = Timeline::from_entries(t.entries.clone());
        assert_eq!(again.plan, Some(0));
        assert_eq!(again.tools.get("c"), Some(&2));
    }

    #[test]
    fn plan_carries_its_explanation_and_clears_it_when_the_next_update_has_none() {
        let mut t = Timeline::default();
        let plan = |explanation: Value| {
            json!({
                "sessionUpdate": "plan",
                "entries": [{"content": "x", "priority": "medium", "status": "in_progress"}],
                "explanation": explanation,
            })
        };
        t.apply(&plan(json!("  Ship the goal view  ")));
        let AgentEntry::Plan { explanation, .. } = &t.entries[0] else { panic!() };
        assert_eq!(explanation.as_deref(), Some("Ship the goal view"));
        // A plan saved before explanations existed restores without one.
        let legacy = serde_json::json!({"type": "plan", "items": [{"content": "x", "status": "pending"}]});
        let restored: AgentEntry = serde_json::from_value(legacy).unwrap();
        assert!(matches!(restored, AgentEntry::Plan { explanation: None, .. }));
        t.apply(&plan(json!(null)));
        let AgentEntry::Plan { explanation, .. } = &t.entries[0] else { panic!() };
        assert_eq!(*explanation, None);
    }

    #[test]
    fn end_turn_records_when_the_last_message_was_answered() {
        let user = |sent: f64| AgentEntry::User {
            text: "q".into(),
            attachments: vec![],
            images: vec![],
            sent_ms: Some(sent),
            done_ms: None,
            steered: false,
            recovery: None,
            retry_attempt: None,
            turn_tokens: None,
            turn_diffs: Vec::new(),
            turn_summary: None,
        };
        let mut t = Timeline::default();
        t.push(user(1.0));
        t.push(AgentEntry::Agent { text: "a".into(), sent_ms: None });
        t.push(user(2.0));
        assert_eq!(t.end_turn(Some(5.0), &HashSet::new()), vec![2]);
        assert!(matches!(t.entries[0], AgentEntry::User { done_ms: None, .. }));
        assert!(matches!(t.entries[2], AgentEntry::User { done_ms: Some(5.0), .. }));
        // Settled once: a later end (a restart) doesn't move it.
        assert_eq!(t.end_turn(Some(9.0), &HashSet::new()), Vec::<usize>::new());
    }

    #[test]
    fn end_turn_records_on_the_message_that_started_the_turn() {
        let user = |sent: f64, steered: bool| AgentEntry::User {
            text: "q".into(),
            attachments: vec![],
            images: vec![],
            sent_ms: Some(sent),
            done_ms: None,
            steered,
            recovery: None,
            retry_attempt: None,
            turn_tokens: None,
            turn_diffs: Vec::new(),
            turn_summary: None,
        };
        let mut t = Timeline::default();
        t.push(user(1.0, false));
        t.push(AgentEntry::Agent { text: "a".into(), sent_ms: None });
        t.push(user(2.0, true));
        // The steered message rides along in the turn: the reply's time belongs to the
        // message that started it.
        assert_eq!(t.end_turn(Some(5.0), &HashSet::new()), vec![0]);
        assert!(matches!(t.entries[0], AgentEntry::User { done_ms: Some(5.0), .. }));
        assert!(matches!(t.entries[2], AgentEntry::User { done_ms: None, .. }));
    }

    #[test]
    fn a_hermes_terminal_call_keeps_its_command_and_times() {
        let text = |t: &str| serde_json::json!([{"type": "content", "content": {"type": "text", "text": t}}]);
        let mut t = Timeline::default();
        t.apply(&serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "tc-0b98b5e30a28",
            "kind": "execute", "title": "terminal: echo ok + 2 commands", "locations": [],
            "content": text("$ echo ok >> notes.txt && wc -l notes.txt")}));
        let AgentEntry::Tool { started_ms, ended_ms, .. } = &t.entries[0] else { panic!() };
        assert!(started_ms.is_some() && ended_ms.is_none());
        t.apply(&serde_json::json!({"sessionUpdate": "tool_call_update", "toolCallId": "tc-0b98b5e30a28",
            "kind": "execute", "status": "completed",
            "content": text("terminal result\n- **output:** 3 notes.txt\n- **exit_code:** 0")}));
        let AgentEntry::Tool { output, status, ended_ms, .. } = &t.entries[0] else { panic!() };
        assert_eq!(*status, AgentToolStatus::Completed);
        assert!(ended_ms.is_some());
        let expected = "$ echo ok >> notes.txt && wc -l notes.txt\nterminal result\n- **output:** 3 notes.txt\n";
        assert_eq!(output.as_deref(), Some(format!("{expected}- **exit_code:** 0").as_str()));
    }

    #[test]
    fn long_output_keeps_its_tail() {
        let s = tail("é".repeat(MAX_OUTPUT));
        assert!(s.starts_with('…') && s.len() <= MAX_OUTPUT + 3);
    }

    #[test]
    fn parses_explicit_attribution_records_permission_wait_and_turn_tokens() {
        let mut t = Timeline::default();
        t.push(AgentEntry::User {
            text: "inspect pod".into(),
            attachments: vec![],
            images: vec![],
            sent_ms: Some(100.0),
            done_ms: None,
            steered: false,
            recovery: None,
            retry_attempt: None,
            turn_tokens: None,
            turn_diffs: Vec::new(),
            turn_summary: None,
        });
        t.apply(&serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "call_1",
            "title": "openidea: check_files",
            "kind": "other",
            "status": "in_progress",
            "_meta": {
                "openidea": {
                    "attribution": {
                        "rawName": "mcp__openidea__check_files",
                        "category": "mcp",
                        "mcpServer": "openidea",
                        "mcpTool": "check_files",
                        "confidence": "observed"
                    }
                }
            }
        }));
        assert_eq!(t.record_permission_wait("call_1", 1250), Some(1));
        t.apply(&serde_json::json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "call_1",
            "status": "completed",
            "content": [{ "type": "content", "content": { "type": "text", "text": "clean" } }]
        }));
        assert_eq!(t.record_turn_tokens(AgentTokens { input: 1000, cached: 200, output: 300 }), Some(0));

        let AgentEntry::Tool { attribution: Some(attr), .. } = &t.entries[1] else {
            panic!("expected structured attribution on tool entry");
        };
        assert_eq!(attr.category, AgentToolCategory::Mcp);
        assert_eq!(attr.mcp_server.as_deref(), Some("openidea"));
        assert_eq!(attr.mcp_tool.as_deref(), Some("check_files"));
        assert_eq!(attr.confidence, AttributionConfidence::Observed);
        assert_eq!(attr.permission_wait_ms, Some(1250));
        assert_eq!(attr.result_bytes, Some(5));

        let AgentEntry::User { turn_tokens: Some(tok), .. } = &t.entries[0] else {
            panic!("expected turn tokens on user entry");
        };
        assert_eq!(tok.input, 1000);
        assert_eq!(tok.output, 300);
        let more = AgentTokens { input: 5, cached: 1, output: 2 };
        assert_eq!(t.add_turn_tokens(&more), Some((0, AgentTokens { input: 1005, cached: 201, output: 302 })));
        assert_eq!(t.last_turn_tokens(), Some(AgentTokens { input: 1005, cached: 201, output: 302 }));
        assert_eq!(Timeline::default().add_turn_tokens(&more), None);
    }

    #[test]
    fn infers_mcp_attribution_for_generic_acp_adapters() {
        let mut t = Timeline::default();
        t.apply(&serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "ext_1",
            "title": "linear: list_issues",
            "kind": "other",
            "status": "completed"
        }));
        let AgentEntry::Tool { attribution: Some(attr), .. } = &t.entries[0] else {
            panic!("expected fallback attribution");
        };
        assert_eq!(attr.category, AgentToolCategory::Mcp);
        assert_eq!(attr.mcp_server.as_deref(), Some("linear"));
        assert_eq!(attr.mcp_tool.as_deref(), Some("list_issues"));
        assert_eq!(attr.confidence, AttributionConfidence::Inferred);
    }
}
