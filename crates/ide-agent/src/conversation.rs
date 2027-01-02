//! A task's conversation and those of its subagents.
//!
//! An agent that supports ACP subagent sessions runs each subagent (Claude Code's Agent
//! tool, Codex's spawned agents) as a child session: `subagent_update` on the parent
//! announces it and reports its state, its own updates carry its session id, and
//! `session_message`s carry what it was asked and what it answered. The parent's
//! timeline shows a card per subagent; each subagent keeps its own timeline.

use crate::model::{AgentEntry, AgentSubagentStatus, AgentSubagentSummary, AgentToolStatus};
use crate::timeline::{Timeline, blocks_text, content_text};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// More than this many subagents in one task is a runaway coordinator, not a list to render.
pub(crate) const MAX_SUBAGENT_SUMMARIES: usize = 200;

/// Where an entry lives: the task's own conversation (`None`) or a subagent's session.
pub(crate) type Session = Option<String>;

#[derive(Default)]
pub(crate) struct Conversation {
    pub main: Timeline,
    /// In the order they started.
    subagents: Vec<Subagent>,
    dropped: HashSet<String>,
    expected_tools: HashMap<String, HashMap<String, ExpectedTool>>,
}

struct ExpectedTool {
    digest: String,
    entry: AgentEntry,
}

// A provider can supply input one field at a time. Only the final digest is saved.
#[derive(Default)]
struct ReplayInput {
    fields: HashMap<Option<String>, blake3::Hash>,
}

impl ReplayInput {
    fn merge(&mut self, input: &Value, digest: &mut String) -> bool {
        let before = self.fields.len();
        let mut observe = |key: Option<&str>, value: &Value| {
            let hash = blake3::hash(value.to_string().as_bytes());
            *self.fields.entry(key.map(str::to_owned)).or_insert(hash) == hash
        };
        let consistent = match input {
            Value::Object(fields) => fields.iter().all(|(key, value)| {
                // Timeline::merge_tool reads both spellings into the same command.
                let field = if key == "cmd" { "command" } else { key };
                observe(Some(field), value)
            }),
            _ => observe(None, input),
        };
        if consistent && self.fields.len() > before {
            // Bind each new fragment to the preceding input, ignoring identical repeats.
            let mut hash = blake3::Hasher::new();
            hash.update(digest.as_bytes());
            hash.update(input.to_string().as_bytes());
            *digest = hash.finalize().to_hex().to_string();
        }
        consistent
    }
}

fn is_local_only_entry(saved: &AgentEntry, next: Option<&AgentEntry>) -> bool {
    match saved {
        // A slash command such as `/goal` is not recorded as a user message by OpenCode.
        AgentEntry::User { .. } => !matches!(next, Some(AgentEntry::User { .. })),
        AgentEntry::Permission { .. }
        | AgentEntry::Notice { .. }
        | AgentEntry::Error { .. }
        | AgentEntry::Question { .. }
        | AgentEntry::Plan { .. } => true,
        AgentEntry::Tool { id, .. } => id.starts_with("shell-"),
        _ => false,
    }
}

fn shared_entry_matches(saved: &AgentEntry, replay: &AgentEntry, last: bool) -> bool {
    match (saved, replay) {
        (
            AgentEntry::User { text: saved, images: saved_images, .. },
            AgentEntry::User { text: replayed, images: replayed_images, .. },
        ) => saved == replayed && saved_images == replayed_images,
        (AgentEntry::Agent { text: saved, .. }, AgentEntry::Agent { text: replayed, .. })
        | (AgentEntry::Thought { text: saved, .. }, AgentEntry::Thought { text: replayed, .. }) => {
            saved == replayed || (last && replayed.starts_with(saved))
        }
        (
            AgentEntry::Tool {
                id: saved_id,
                title: saved_title,
                kind: saved_kind,
                status: saved_status,
                locations: saved_locations,
                images: saved_images,
                output: saved_output,
                diffs: saved_diffs,
                command: saved_command,
                raw_command: saved_raw_command,
                description: saved_description,
                compaction: saved_compaction,
                ..
            },
            AgentEntry::Tool {
                id: replayed_id,
                title: replayed_title,
                kind: replayed_kind,
                status: replayed_status,
                locations: replayed_locations,
                images: replayed_images,
                output: replayed_output,
                diffs: replayed_diffs,
                command: replayed_command,
                raw_command: replayed_raw_command,
                description: replayed_description,
                compaction: replayed_compaction,
                ..
            },
        ) => {
            saved_id == replayed_id
                && saved_title == replayed_title
                && saved_kind == replayed_kind
                && saved_locations == replayed_locations
                && saved_images == replayed_images
                && saved_diffs == replayed_diffs
                && saved_command == replayed_command
                && saved_raw_command == replayed_raw_command
                && saved_description == replayed_description
                && saved_compaction == replayed_compaction
                && shared_tool_state_matches(saved_status, saved_output, replayed_status, replayed_output, last)
        }
        (
            AgentEntry::Plan { items: saved, explanation: saved_explanation },
            AgentEntry::Plan { items: replayed, explanation: replayed_explanation },
        ) => saved == replayed && saved_explanation == replayed_explanation,
        _ => false,
    }
}

fn shared_tool_state_matches(
    saved_status: &AgentToolStatus,
    saved_output: &Option<String>,
    replayed_status: &AgentToolStatus,
    replayed_output: &Option<String>,
    last: bool,
) -> bool {
    let output_matches = saved_output == replayed_output
        || (last
            && match (saved_output, replayed_output) {
                (Some(saved), Some(replayed)) => replayed.starts_with(saved),
                (None, Some(_)) => true,
                _ => false,
            });
    output_matches
        && (saved_status == replayed_status
            || (last
                && matches!(saved_status, AgentToolStatus::Pending | AgentToolStatus::Running)
                && matches!(replayed_status, AgentToolStatus::Completed | AgentToolStatus::Failed)))
}

fn merge_shared_entry(saved: &AgentEntry, replay: &AgentEntry, last: bool) -> AgentEntry {
    match (saved, replay) {
        (AgentEntry::Agent { text: saved_text, sent_ms }, AgentEntry::Agent { text: replayed_text, .. })
            if last && replayed_text != saved_text && replayed_text.starts_with(saved_text) =>
        {
            AgentEntry::Agent { text: replayed_text.clone(), sent_ms: *sent_ms }
        }
        (AgentEntry::Thought { text: saved_text, started_ms }, AgentEntry::Thought { text: replayed_text, .. })
            if last && replayed_text != saved_text && replayed_text.starts_with(saved_text) =>
        {
            AgentEntry::Thought { text: replayed_text.clone(), started_ms: *started_ms }
        }
        (AgentEntry::Tool { started_ms, ended_ms, attribution, .. }, AgentEntry::Tool { .. }) if saved != replay => {
            let mut merged = replay.clone();
            if let AgentEntry::Tool {
                started_ms: replayed_started,
                ended_ms: replayed_ended,
                attribution: replayed_attribution,
                ..
            } = &mut merged
            {
                *replayed_started = *started_ms;
                if ended_ms.is_some() {
                    *replayed_ended = *ended_ms;
                }
                if attribution.is_some() {
                    *replayed_attribution = attribution.clone();
                }
            }
            merged
        }
        _ => saved.clone(),
    }
}

struct Subagent {
    id: String,
    /// The session that started it.
    parent: Session,
    agent_id: Option<String>,
    recovered: bool,
    tool_inputs: HashMap<String, Option<String>>,
    replay_inputs: HashMap<String, ReplayInput>,
    timeline: Timeline,
}

/// A subagent's conversation, as saved with its task.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedSubagent {
    pub id: String,
    pub parent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// The IDE stopped this card during recovery. The recording has no terminal event yet.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    recovered: bool,
    // None marks an ambiguous declaration which cannot safely receive a later result.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    tool_inputs: HashMap<String, Option<String>>,
    pub entries: Vec<AgentEntry>,
}

impl From<SavedSubagent> for Subagent {
    fn from(saved: SavedSubagent) -> Self {
        Self {
            id: saved.id,
            parent: saved.parent,
            agent_id: saved.agent_id,
            recovered: saved.recovered,
            tool_inputs: saved.tool_inputs,
            replay_inputs: HashMap::new(),
            timeline: Timeline::from_entries(saved.entries),
        }
    }
}

fn same_replayed_entry(
    saved: &Conversation,
    verified: &HashMap<String, &Timeline>,
    entry: &mut AgentEntry,
    previous: &AgentEntry,
    may_complete: bool,
    expected_tool: Option<&AgentEntry>,
) -> bool {
    // Tool and subagent clocks are assigned on receipt, even during replay.
    match (&mut *entry, previous) {
        (
            AgentEntry::Tool { id, started_ms, ended_ms, .. },
            AgentEntry::Tool { id: prior_id, started_ms: start, ended_ms: end, status: prior_status, .. },
        ) if id == prior_id => {
            *started_ms = *start;
            // Recovery marks outstanding calls failed without assigning an end time.
            // Compare the call at its original position, allowing only its own result.
            if may_complete
                && end.is_none()
                && start.is_some()
                && matches!(
                    previous,
                    AgentEntry::Tool {
                        status: AgentToolStatus::Failed | AgentToolStatus::Running | AgentToolStatus::Pending,
                        output: None,
                        ..
                    }
                )
            {
                let mut call = entry.clone();
                if let AgentEntry::Tool { status, ended_ms, output, attribution, .. } = &mut call {
                    *status = *prior_status;
                    *ended_ms = None;
                    *output = None;
                    if let Some(meta) = attribution {
                        meta.result_bytes = None;
                    }
                }
                return &call == expected_tool.unwrap_or(previous);
            }
            *ended_ms = *end;
        }
        (
            AgentEntry::Subagent { started_ms, ended_ms, status, .. },
            AgentEntry::Subagent { id, started_ms: start, ended_ms: end, status: prior, .. },
        ) => {
            *started_ms = *start;
            let recovered =
                *prior == AgentSubagentStatus::Cancelled && saved.subagents.iter().any(|s| s.id == *id && s.recovered);
            if (recovered || *prior == AgentSubagentStatus::Running)
                && matches!(
                    status,
                    AgentSubagentStatus::Running | AgentSubagentStatus::Done | AgentSubagentStatus::Cancelled
                )
            {
                // The declaration stays fixed. Only a verified child can advance its tool summary.
                let mut expected = previous.clone();
                if let AgentEntry::Subagent {
                    status: expected_status, ended_ms: expected_end, tools, activity, ..
                } = &mut expected
                {
                    *expected_status = *status;
                    *expected_end = *ended_ms;
                    if let Some(child) = verified.get(id) {
                        let (count, latest) = child.tool_activity();
                        if count >= *tools {
                            *tools = count;
                            *activity = latest;
                        }
                    }
                }
                return *entry == expected;
            }
            *ended_ms = *end;
        }
        _ => {}
    }
    entry == previous
}

impl Conversation {
    pub fn restore(main: Vec<AgentEntry>, subagents: Vec<SavedSubagent>) -> Self {
        Self {
            main: Timeline::from_entries(main),
            dropped: HashSet::new(),
            expected_tools: HashMap::new(),
            subagents: subagents.into_iter().map(Subagent::from).collect(),
        }
    }

    /// A later user turn or answer closes interrupted calls. Only the last turn may still be
    /// arriving. On refresh, defer that turn without trimming any saved entries.
    pub fn defer_tool_tail(&mut self, saved_len: Option<usize>) -> Option<usize> {
        let entries = &self.main.entries;
        let turn = entries.iter().rposition(|e| matches!(e, AgentEntry::User { .. })).unwrap_or(0);
        // Some agents never record how a call ended: once they went on to answer, it is over.
        let turn =
            entries[turn..].iter().rposition(|e| matches!(e, AgentEntry::Agent { .. })).map_or(turn, |i| turn + i);
        let pending = entries[turn..].iter().position(|entry| {
            matches!(entry, AgentEntry::Tool { status: AgentToolStatus::Pending | AgentToolStatus::Running, .. })
        })?;
        let cut = saved_len.map_or(turn + pending, |len| len.max(turn));
        if cut >= entries.len() {
            return None;
        }
        self.truncate(cut);
        Some(cut)
    }

    /// Replay new input against the saved call independently of the provider's explicit
    /// title, kind and locations. Only input-derived changes may advance an open call.
    pub fn refresh_candidate(&self) -> Self {
        let mut candidate = Self::default();
        for child in &self.subagents {
            for entry in &child.timeline.entries {
                if let AgentEntry::Tool { id, ended_ms: None, output: None, .. } = entry
                    && let Some(Some(digest)) = child.tool_inputs.get(id)
                {
                    candidate
                        .expected_tools
                        .entry(child.id.clone())
                        .or_default()
                        .insert(id.clone(), ExpectedTool { digest: digest.clone(), entry: entry.clone() });
                }
            }
        }
        candidate
    }

    /// Validate every saved timeline before publishing any of the replay.
    pub fn recording_changes(&mut self, saved: &Self) -> Option<Vec<(Session, usize)>> {
        if self.main.entries.is_empty() || self.subagents.iter().any(|s| s.tool_inputs.values().any(Option::is_none)) {
            return None;
        }
        let expected_tools = std::mem::take(&mut self.expected_tools);
        let mut new_inputs = HashMap::new();
        for old in &saved.subagents {
            let child = self.subagents.iter().find(|s| s.id == old.id && s.parent == old.parent)?;
            for (id, input) in &old.tool_inputs {
                if child.tool_inputs.get(id)? != input {
                    let expected = expected_tools.get(&old.id)?.get(id)?;
                    if child.tool_inputs.get(id)?.as_ref()? != &expected.digest {
                        return None;
                    }
                    new_inputs.insert((old.id.as_str(), id.as_str()), &expected.entry);
                }
            }
        }
        let mut changed = Vec::new();
        let timelines = std::iter::once((None, &mut self.main))
            .chain(self.subagents.iter_mut().map(|s| (Some(s.id.clone()), &mut s.timeline)));
        // Children are announced after their parents. Check their prefixes before the parent cards.
        let mut verified = HashMap::new();
        for (owner, timeline) in timelines.rev() {
            let old = saved.timeline(&owner).map_or(&[][..], |t| t.entries.as_slice());
            // Older replays omitted child user chunks. Still require every saved tool and reply in order.
            let missing_users = owner.is_some() && !old.iter().any(|e| matches!(e, AgentEntry::User { .. }));
            // Multiple calls can be in flight in a child. Only a recovered child may
            // finish a synthetically failed call. A real terminal child stays immutable.
            let recovered = owner.as_ref().is_some_and(|id| saved.subagents.iter().any(|s| s.id == *id && s.recovered));
            let mut previous = old.iter().peekable();
            for (index, entry) in timeline.entries.iter_mut().enumerate() {
                // An input update may change only the digest, which still needs saving.
                let expected = match (&owner, &*entry) {
                    (Some(child), AgentEntry::Tool { id, .. }) => {
                        new_inputs.get(&(child.as_str(), id.as_str())).copied()
                    }
                    _ => None,
                };
                if !(missing_users && matches!(entry, AgentEntry::User { sent_ms: None, .. }))
                    && let Some(prior) = previous.next()
                {
                    let may_complete = if owner.is_none() {
                        previous.peek().is_none()
                    } else {
                        recovered
                            || matches!(
                                prior,
                                AgentEntry::Tool { status: AgentToolStatus::Running | AgentToolStatus::Pending, .. }
                            )
                    };
                    if !same_replayed_entry(saved, &verified, entry, prior, may_complete, expected) {
                        return None;
                    }
                }
                if expected.is_some() || old.get(index) != Some(entry) {
                    changed.push((owner.clone(), index));
                }
            }
            if previous.next().is_some() {
                return None;
            }
            if let Some(id) = owner {
                verified.insert(id, &*timeline);
            }
        }
        Some(changed)
    }

    /// One row per subagent, as the task tree lists them, oldest first. Built from the cards the
    /// parent timelines show, so it costs a lookup per subagent and no scan of the entries.
    pub fn subagent_summaries(&self) -> Vec<AgentSubagentSummary> {
        let visible = self.reachable_subagents(self.main.entries.len());
        let mut out: Vec<AgentSubagentSummary> = self
            .subagents
            .iter()
            .filter(|sub| visible.contains(&sub.id))
            .filter_map(|sub| {
                let AgentEntry::Subagent {
                    title,
                    description,
                    status,
                    error,
                    activity,
                    model,
                    started_ms,
                    ended_ms,
                    cancellable,
                    ..
                } = self.timeline(&sub.parent)?.subagent_card(&sub.id)?
                else {
                    return None;
                };
                Some(AgentSubagentSummary {
                    id: sub.id.clone(),
                    parent: sub.parent.clone(),
                    title: title.clone(),
                    description: description.clone(),
                    status: *status,
                    error: error.clone(),
                    activity: activity.clone(),
                    model: model.clone(),
                    started_ms: *started_ms,
                    ended_ms: *ended_ms,
                    cancellable: *cancellable,
                })
            })
            .collect();
        out.sort_by(|a, b| a.started_ms.total_cmp(&b.started_ms));
        // Keep the latest: those are the ones that may still be working.
        out.drain(..out.len().saturating_sub(MAX_SUBAGENT_SUMMARIES));
        out
    }

    /// Merges a full replay of a shared session (OpenCode) into the saved conversation. Such a
    /// replay may omit local prompts (a `/goal` command) and shell commands, and may extend a
    /// reply or thought that was still streaming when the task last saved. Matched entries keep
    /// their local timestamps and local-only entries stay where they were; a conflict keeps the
    /// saved conversation untouched.
    pub fn sync_shared_replay(&mut self, replay: &Conversation) -> Option<Vec<(Session, usize)>> {
        if !self.subagents.is_empty() || !replay.subagents.is_empty() || replay.main.entries.is_empty() {
            return None;
        }
        let old = &self.main.entries;
        let mut merged = Vec::with_capacity(old.len().max(replay.main.entries.len()));
        let mut changed = Vec::new();
        let (mut i, mut j) = (0, 0);
        while j < replay.main.entries.len() {
            let next = &replay.main.entries[j];
            if i < old.len() {
                let last = i + 1 == old.len();
                if shared_entry_matches(&old[i], next, last) {
                    let index = merged.len();
                    let entry = merge_shared_entry(&old[i], next, last);
                    if entry != old[i] {
                        changed.push((None, index));
                    }
                    merged.push(entry);
                    i += 1;
                    j += 1;
                    continue;
                }
                if is_local_only_entry(&old[i], Some(next)) {
                    merged.push(old[i].clone());
                    i += 1;
                    continue;
                }
                return None;
            }
            let index = merged.len();
            merged.push(next.clone());
            changed.push((None, index));
            j += 1;
        }
        while i < old.len() {
            if !is_local_only_entry(&old[i], None) {
                return None;
            }
            merged.push(old[i].clone());
            i += 1;
        }
        if !changed.is_empty() {
            self.main = Timeline::from_entries(merged);
            self.expected_tools.clear();
        }
        Some(changed)
    }

    pub fn saved_subagents(&self) -> Vec<SavedSubagent> {
        self.subagents
            .iter()
            .map(|s| SavedSubagent {
                id: s.id.clone(),
                parent: s.parent.clone(),
                agent_id: s.agent_id.clone(),
                recovered: s.recovered,
                tool_inputs: s.tool_inputs.clone(),
                entries: s.timeline.entries.clone(),
            })
            .collect()
    }

    /// Every reachable subagent's session id, in start order: parents precede their children.
    /// Deleting the task's own session must delete these too, children first, or the agent keeps
    /// them as sessions with no parent.
    pub fn subagent_session_ids(&self) -> Vec<String> {
        let visible = self.reachable_subagents(self.main.entries.len());
        self.subagents.iter().filter(|sub| visible.contains(&sub.id)).map(|sub| sub.id.clone()).collect()
    }

    /// Links for restoring the driver's subagents. A fork or rollback keeps only the first
    /// `len` main entries, so children of discarded cards have no session to return to.
    pub fn agent_links(&self, len: usize) -> Vec<Value> {
        let visible = self.reachable_subagents(len);
        let mut links = Vec::new();
        // Parents precede their children, including parents that have no agent id.
        for sub in &self.subagents {
            if !visible.contains(&sub.id) {
                continue;
            }
            if let Some(agent) = &sub.agent_id {
                links.push(serde_json::json!({"sessionId": sub.id, "agentId": agent, "parent": sub.parent}));
            }
        }
        links
    }

    /// The subagents still reachable from the first `len` entries of the task's own timeline: a
    /// subagent of a dropped card is dropped too, however deep it sits.
    fn reachable_subagents(&self, len: usize) -> HashSet<String> {
        let mut visible: HashSet<String> = self
            .main
            .entries
            .iter()
            .take(len)
            .filter_map(|entry| match entry {
                AgentEntry::Subagent { id, .. } => Some(id.clone()),
                _ => None,
            })
            .collect();
        for sub in &self.subagents {
            if visible.contains(sub.parent.as_deref().unwrap_or(&sub.id)) {
                visible.insert(sub.id.clone());
            }
        }
        visible
    }

    /// Subagent cards, with the session whose timeline holds each one.
    pub fn saved_subagent_cards(&self) -> Vec<(Session, AgentEntry)> {
        let mut cards = Vec::new();
        let mut take = |owner: Session, timeline: &Timeline| {
            cards.extend(
                timeline
                    .entries
                    .iter()
                    .filter(|e| matches!(e, AgentEntry::Subagent { .. }))
                    .cloned()
                    .map(|entry| (owner.clone(), entry)),
            );
        };
        take(None, &self.main);
        for sub in &self.subagents {
            take(Some(sub.id.clone()), &sub.timeline);
        }
        cards
    }

    /// Replaces the saved subagent conversations and cards, leaving the main transcript.
    pub fn restore_subagents(&mut self, subagents: Vec<SavedSubagent>, cards: Vec<(Session, AgentEntry)>) {
        self.subagents = subagents.into_iter().map(Subagent::from).collect();
        for (owner, entry) in cards {
            if let Some(timeline) = self.timeline_mut(&owner) {
                timeline.upsert_subagent_card(entry);
            }
        }
    }

    pub fn timeline(&self, session: &Session) -> Option<&Timeline> {
        match session {
            None => Some(&self.main),
            Some(id) => self.subagents.iter().find(|s| &s.id == id).map(|s| &s.timeline),
        }
    }

    /// Every subagent id and its timeline entries, in start order.
    pub fn subagent_entries(&self) -> impl Iterator<Item = (&str, &[AgentEntry])> {
        self.subagents.iter().map(|s| (s.id.as_str(), s.timeline.entries.as_slice()))
    }

    /// Visits `(subagent_id, entries)` for the main conversation (`""`) and each subagent.
    pub fn timelines(&self) -> impl Iterator<Item = (&str, &[AgentEntry])> {
        std::iter::once(("", self.main.entries.as_slice())).chain(self.subagent_entries())
    }

    pub fn timeline_mut(&mut self, session: &Session) -> Option<&mut Timeline> {
        match session {
            None => Some(&mut self.main),
            Some(id) => self.subagents.iter_mut().find(|s| &s.id == id).map(|s| &mut s.timeline),
        }
    }

    fn parent_of(&self, id: &str) -> Option<&Session> {
        self.subagents.iter().find(|s| s.id == id).map(|s| &s.parent)
    }

    /// The session an update for session id `session` belongs to: a known subagent's, else the task's.
    pub fn owner(&self, session: Option<&str>) -> Session {
        session.filter(|s| self.parent_of(s).is_some()).map(str::to_owned)
    }

    /// The parent's title (or description) for subagent `id`.
    pub fn label(&self, id: &str) -> Option<String> {
        let parent = self.parent_of(id)?;
        self.timeline(parent)?.entries.iter().find_map(|e| match e {
            AgentEntry::Subagent { id: card, title, description, .. } if card == id => {
                title.clone().or_else(|| description.clone())
            }
            _ => None,
        })
    }

    /// Applies one `session/update` of session id `session` (the task's own when unknown);
    /// returns the entries it added or changed.
    pub fn apply(&mut self, session: Option<&str>, update: &Value, now: f64) -> Vec<(Session, usize)> {
        self.apply_with_stamp(session, update, now, Some(now))
    }

    /// Like [`Conversation::apply`], for replayed history whose text/reasoning entries must not be
    /// stamped with the current clock.
    pub fn apply_replayed(&mut self, session: Option<&str>, update: &Value, now: f64) -> Vec<(Session, usize)> {
        if update["sessionUpdate"] == "user_message_chunk" {
            let owner = self.owner(session);
            return self
                .timeline_mut(&owner)
                .and_then(|timeline| Self::replay_user_chunk(timeline, update))
                .map(|index| (owner, index))
                .into_iter()
                .collect();
        }
        if let Some(session) = session
            && let Some(kind @ ("tool_call" | "tool_call_update")) = update["sessionUpdate"].as_str()
            && let Some(child) = self.subagents.iter_mut().find(|s| s.id == session)
            && (kind == "tool_call" || update.get("rawInput").is_some())
        {
            let id = update["toolCallId"].as_str().unwrap_or_default();
            if kind == "tool_call" {
                child
                    .tool_inputs
                    .entry(id.to_owned())
                    .and_modify(|v| *v = None)
                    .or_insert_with(|| (!id.is_empty()).then(String::new));
            }
            if let Some(input) = update.get("rawInput")
                && let Some(slot) = child.tool_inputs.get_mut(id)
                && let Some(digest) = slot
            {
                // Start projecting only when replay reaches the saved input prefix.
                let expected = self
                    .expected_tools
                    .get_mut(session)
                    .and_then(|tools| tools.get_mut(id))
                    .filter(|tool| tool.digest == *digest);
                if !child.replay_inputs.entry(id.to_owned()).or_default().merge(input, digest) {
                    *slot = None;
                } else if let Some(tool) = expected
                    && tool.digest != *digest
                {
                    Timeline::merge_tool(&mut tool.entry, &serde_json::json!({"rawInput": input}));
                    tool.digest.clone_from(digest);
                }
            }
        }
        self.apply_with_stamp(session, update, now, None)
    }

    // AIR terminal events can only update a child already announced by its parent.
    pub fn orphan_cursor_update(&self, session: Option<&str>, kind: &str, update: &Value) -> bool {
        kind == "subagent_update"
            && !crate::timeline::is_announcement(update)
            && update["sessionId"].as_str().and_then(|id| self.parent_of(id)) != Some(&self.owner(session))
    }

    fn replay_user_chunk(timeline: &mut Timeline, update: &Value) -> Option<usize> {
        let content = update.get("content");
        let image = content.and_then(crate::images::from_content);
        let text = if image.is_some() { String::new() } else { content_text(content).unwrap_or_default() };
        if text.is_empty() && image.is_none() {
            return None;
        }
        let entries = &mut timeline.entries;
        Some(
            // The chunks of one message arrive in a row.
            if let Some(AgentEntry::User { text: shown, images, .. }) = entries.last_mut() {
                shown.push_str(&text);
                images.extend(image);
                entries.len() - 1
            } else {
                timeline.push(AgentEntry::User {
                    text,
                    attachments: Vec::new(),
                    images: image.into_iter().collect(),
                    sent_ms: None,
                    done_ms: None,
                    steered: false,
                    recovery: None,
                    retry_attempt: None,
                    turn_tokens: None,
                    turn_diffs: Vec::new(),
                    turn_summary: None,
                })
            },
        )
    }

    fn apply_with_stamp(
        &mut self,
        session: Option<&str>,
        update: &Value,
        now: f64,
        stamp_ms: Option<f64>,
    ) -> Vec<(Session, usize)> {
        let owner = self.owner(session);
        let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or_default();
        let mut out = Vec::new();
        match kind {
            "subagent_update" => {
                let Some(id) = update.get("sessionId").and_then(Value::as_str) else { return out };
                if self.parent_of(id).is_none() {
                    self.subagents.push(Subagent {
                        id: id.to_owned(),
                        parent: owner,
                        agent_id: None,
                        recovered: false,
                        tool_inputs: HashMap::new(),
                        replay_inputs: HashMap::new(),
                        timeline: Timeline::default(),
                    });
                }
                if let Some(agent) = update.pointer("/_meta/openidea/agentId").and_then(Value::as_str)
                    && let Some(sub) = self.subagents.iter_mut().find(|s| s.id == id)
                {
                    sub.agent_id = Some(agent.to_owned());
                }
                let parent = self.parent_of(id).cloned().flatten();
                let Some(timeline) = self.timeline_mut(&parent) else { return out };
                let (index, stopped, resumed) = timeline.subagent(id, update, now);
                out.push((parent, index));
                if resumed && let Some(child) = self.timeline_mut(&Some(id.to_owned())) {
                    child.seal();
                }
                if stopped && let Some(child) = self.timeline_mut(&Some(id.to_owned())) {
                    let id = Some(id.to_owned());
                    out.extend(child.end_turn(None, &HashSet::new()).into_iter().map(|i| (id.clone(), i)));
                }
            }
            "session_message" | "session_message_chunk" => {
                let append = kind == "session_message_chunk";
                let text = if append {
                    content_text(update.get("content")).unwrap_or_default()
                } else {
                    blocks_text(update.get("content"))
                };
                let field = |k: &str| update.get(k).and_then(Value::as_str).map(str::to_owned);
                let (sender, recipient) = (field("senderSessionId"), field("recipientSessionId"));
                let ours =
                    |s: &Option<String>| s.as_deref().filter(|s| self.parent_of(s) == Some(&owner)).map(str::to_owned);
                // Between this session and a subagent of it: the subagent's task or answer, on its card.
                let card = ours(&recipient).map(|c| (c, false)).or_else(|| ours(&sender).map(|c| (c, true)));
                let Some(timeline) = self.timeline_mut(&owner) else { return out };
                let index = match card {
                    Some((child, reply)) => timeline.card_message(&child, reply, &text, append),
                    None => {
                        let id = field("messageId").unwrap_or_default();
                        Some(timeline.message(&id, sender != owner, &text, append))
                    }
                };
                out.extend(index.map(|i| (owner, i)));
            }
            _ => {
                let Some(timeline) = self.timeline_mut(&owner) else { return out };
                out.extend(timeline.apply_at(update, stamp_ms).changed.into_iter().map(|i| (owner.clone(), i)));
                if let Some(id) = owner.as_deref()
                    && matches!(kind, "tool_call" | "tool_call_update")
                {
                    out.extend(self.refresh_card(id));
                }
            }
        }
        out
    }

    /// Updates subagent `id`'s card from its timeline.
    fn refresh_card(&mut self, id: &str) -> Option<(Session, usize)> {
        let parent = self.parent_of(id)?.clone();
        let child = self.subagents.iter().position(|s| s.id == id)?;
        let timeline = std::mem::take(&mut self.subagents[child].timeline);
        let changed = self.timeline_mut(&parent).and_then(|p| p.card_activity(id, &timeline));
        self.subagents[child].timeline = timeline;
        changed.map(|i| (parent, i))
    }

    /// Native question and subagent identifiers may be reused by the next provider.
    /// Give retired cards private IDs and keep their recorded conversations reachable.
    pub fn archive_session(&mut self) -> Vec<(Session, usize)> {
        self.dropped.clear();
        let ids: std::collections::HashMap<_, _> = self
            .subagents
            .iter()
            .filter(|s| !s.id.starts_with("openidea-history/"))
            .map(|s| (s.id.clone(), format!("openidea-history/{}", uuid::Uuid::new_v4())))
            .collect();
        let mut dirty = Vec::new();
        let mut archive = |owner: Session, timeline: &mut Timeline| {
            timeline.archive_cards();
            for (index, entry) in timeline.entries.iter_mut().enumerate() {
                match entry {
                    AgentEntry::Subagent { id, .. } if ids.contains_key(id) => *id = ids[id].clone(),
                    AgentEntry::Question { id, chosen, .. } if !id.starts_with("openidea-history/") => {
                        *id = format!("openidea-history/{}", uuid::Uuid::new_v4());
                        chosen.get_or_insert_with(|| "Skipped".into());
                    }
                    _ => continue,
                }
                dirty.push((owner.clone(), index));
            }
        };
        archive(None, &mut self.main);
        for sub in &mut self.subagents {
            sub.agent_id = None;
            if let Some(id) = ids.get(&sub.id) {
                sub.id = id.clone();
            }
            if let Some(parent) = sub.parent.as_ref().and_then(|id| ids.get(id)) {
                sub.parent = Some(parent.clone());
            }
            archive(Some(sub.id.clone()), &mut sub.timeline);
        }
        dirty
    }

    /// Late requests can still name a session whose card was removed.
    pub fn is_dropped(&self, session: Option<&str>) -> bool {
        session.is_some_and(|id| self.dropped.contains(id))
    }

    /// A parent can deliver a message on behalf of a removed subagent.
    pub fn drops_update(&self, session: Option<&str>, kind: &str, update: &Value) -> bool {
        let dropped = |key: &str| self.is_dropped(update[key].as_str());
        self.is_dropped(session)
            || match kind {
                "subagent_update" => dropped("sessionId"),
                "session_message" | "session_message_chunk" => {
                    dropped("senderSessionId") || dropped("recipientSessionId")
                }
                _ => false,
            }
    }

    /// Subagents whose cards occur only after the cut, together with their descendants.
    pub fn subagents_after(&self, cut: usize) -> HashSet<String> {
        let mut kept = HashSet::new();
        let mut dropped = HashSet::new();
        for (index, entry) in self.main.entries.iter().enumerate() {
            if let AgentEntry::Subagent { id, .. } = entry {
                if index < cut {
                    kept.insert(id.as_str());
                } else if !kept.contains(id.as_str()) {
                    dropped.insert(id.clone());
                }
            }
        }
        for sub in &self.subagents {
            let Some(parent) = sub.parent.as_deref() else { continue };
            if kept.contains(parent) {
                kept.insert(&sub.id);
                dropped.remove(&sub.id);
            } else if dropped.contains(parent) && !kept.contains(sub.id.as_str()) {
                dropped.insert(sub.id.clone());
            }
        }
        dropped
    }

    /// Keeps the task's first `len` entries, and the subagents still shown in them.
    pub fn truncate(&mut self, len: usize) {
        let removed = self.subagents_after(len);
        self.main.truncate(len);
        self.subagents.retain(|sub| !removed.contains(&sub.id));
        self.dropped.extend(removed);
    }

    /// Records permission wait latency onto the matching tool call in `session`.
    pub fn record_permission_wait(&mut self, session: &Session, tool_call_id: &str, wait_ms: u32) -> Option<usize> {
        self.timeline_mut(session)?.record_permission_wait(tool_call_id, wait_ms)
    }

    /// Settles what an ended turn of the task left open. Subagents work on (in the background),
    /// and the requests in `open`, which they asked, stay open.
    pub fn end_turn(&mut self, done: Option<f64>, open: &HashSet<u32>) -> Vec<(Session, usize)> {
        self.main.end_turn(done, open).into_iter().map(|i| (None, i)).collect()
    }

    /// Settles everything left open once the agent is gone, subagents included.
    pub fn settle(&mut self, now: f64) -> Vec<(Session, usize)> {
        let none = HashSet::new();
        let mut out: Vec<(Session, usize)> = self.main.end_turn(None, &none).into_iter().map(|i| (None, i)).collect();
        out.extend(self.main.stop_subagents(now).into_iter().map(|i| (None, i)));
        for s in &mut self.subagents {
            let id = Some(s.id.clone());
            let mut changed = s.timeline.end_turn(None, &none);
            changed.extend(s.timeline.stop_subagents(now));
            out.extend(changed.into_iter().map(|i| (id.clone(), i)));
        }
        for (owner, index) in &out {
            if let Some(AgentEntry::Subagent { id, .. }) = self.timeline(owner).and_then(|t| t.entries.get(*index)) {
                let id = id.clone();
                if let Some(child) = self.subagents.iter_mut().find(|s| s.id == id) {
                    child.recovered = true;
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{AgentSubagentStatus, AgentToolStatus};
    use serde_json::json;

    fn card(c: &Conversation, session: &Session, index: usize) -> AgentEntry {
        c.timeline(session).unwrap().entries[index].clone()
    }

    #[test]
    fn only_reachable_subagents_keep_their_links() {
        let mut c = Conversation::default();
        for (parent, id, agent) in [(None, "first", "a1"), (None, "second", "a2"), (Some("second"), "nested", "a3")] {
            c.apply(
                parent,
                &json!({"sessionUpdate": "subagent_update", "sessionId": id,
                "_meta": {"openidea": {"agentId": agent}}}),
                1.0,
            );
        }
        let first = json!({"sessionId": "first", "agentId": "a1", "parent": null});
        assert_eq!(
            c.agent_links(2),
            [
                first.clone(),
                json!({"sessionId": "second", "agentId": "a2", "parent": null}),
                json!({"sessionId": "nested", "agentId": "a3", "parent": "second"})
            ]
        );
        assert_eq!(c.agent_links(1).as_slice(), std::slice::from_ref(&first));
        c.truncate(1);
        assert_eq!(c.agent_links(1), [first]);
        c.archive_session();
        assert!(c.agent_links(1).is_empty());
    }

    #[test]
    fn subagent_summaries_follow_the_cards() {
        let mut c = Conversation::default();
        c.apply(None, &json!({"sessionUpdate": "subagent_update", "sessionId": "outer", "title": "Explore"}), 1.0);
        c.apply(
            Some("outer"),
            &json!({"sessionUpdate": "subagent_update", "sessionId": "inner", "description": "nested work"}),
            2.0,
        );
        c.apply(
            None,
            &json!({"sessionUpdate": "subagent_update", "sessionId": "outer", "state": {"state": "idle"}}),
            3.0,
        );
        let summaries = c.subagent_summaries();
        assert_eq!(summaries.len(), 2);
        assert_eq!(summaries[0].id, "outer");
        assert_eq!(summaries[0].title.as_deref(), Some("Explore"));
        assert_eq!(summaries[0].parent, None);
        assert_eq!(summaries[0].started_ms, 1.0);
        assert_eq!(summaries[1].id, "inner");
        assert_eq!(summaries[1].parent.as_deref(), Some("outer"));
        assert_eq!(summaries[1].description.as_deref(), Some("nested work"));
        // Dropping the card drops its row, and the row of everything it started.
        c.truncate(0);
        assert!(c.subagent_summaries().is_empty());
    }

    #[test]
    fn a_long_subagent_list_keeps_the_latest() {
        let mut c = Conversation::default();
        for i in 0..MAX_SUBAGENT_SUMMARIES + 5 {
            let update = json!({"sessionUpdate": "subagent_update", "sessionId": format!("s{i}"), "title": "Explore"});
            c.apply(None, &update, i as f64);
        }
        let summaries = c.subagent_summaries();
        assert_eq!(summaries.len(), MAX_SUBAGENT_SUMMARIES);
        assert_eq!(summaries[0].id, "s5");
        assert_eq!(summaries.last().unwrap().id, format!("s{}", MAX_SUBAGENT_SUMMARIES + 4));
    }

    #[test]
    fn recording_an_agent_id_preserves_the_finished_card() {
        let mut c = Conversation::default();
        c.apply(
            None,
            &json!({"sessionUpdate": "subagent_update", "sessionId": "child", "state": {"state": "running"}}),
            1.0,
        );
        c.apply(None, &json!({"sessionUpdate": "subagent_update", "sessionId": "child", "state": {"state": "idle", "stopReason": "end_turn"}}), 2.0);
        let before = card(&c, &None, 0);
        c.apply(None, &json!({"sessionUpdate": "subagent_update", "sessionId": "child", "_meta": {"openidea": {"agentId": "a1"}}}), 3.0);
        assert_eq!(card(&c, &None, 0), before);
        assert_eq!(c.agent_links(1), [json!({"sessionId": "child", "agentId": "a1", "parent": null})]);
    }

    #[test]
    fn cursor_launch_tools_are_hidden_only_in_their_own_session() {
        let tool = json!({"sessionUpdate": "tool_call", "toolCallId": "t", "title": "Task: Explore"});
        let done = json!({"sessionUpdate": "tool_call_update", "toolCallId": "t", "status": "completed"});
        let spawn = json!({"sessionUpdate": "subagent_update", "sessionId": "child", "title": "Explore",
            "_meta": {"openidea": {"announce": true}, "cursor": {"toolCallId": "t"}}});
        for tool_first in [false, true] {
            let mut c = Conversation::default();
            if tool_first {
                c.apply(None, &tool, 1.0);
            }
            assert_eq!(c.apply(None, &spawn, 2.0), [(None, 0)]);
            assert!(c.apply(None, &done, 3.0).is_empty());
            assert!(c.apply(None, &tool, 4.0).is_empty());
            assert!(c.apply(None, &done, 5.0).is_empty());
            assert!(matches!(c.main.entries.as_slice(), [AgentEntry::Subagent { .. }]));
            c.apply(Some("child"), &tool, 6.0);
            assert!(matches!(card(&c, &Some("child".into()), 0), AgentEntry::Tool { .. }));
            c.main.isolate_session(1);
            assert_eq!(c.apply(None, &tool, 7.0), [(None, 1)]);
        }
        for cursor in [json!({}), json!({"toolCallId": ""})] {
            let mut c = Conversation::default();
            let mut unlinked = spawn.clone();
            unlinked["_meta"]["cursor"] = cursor;
            c.apply(None, &tool, 1.0);
            assert_eq!(c.apply(None, &unlinked, 2.0), [(None, 1)]);
            assert_eq!(c.apply(None, &done, 3.0), [(None, 0)]);
        }
    }

    #[test]
    fn cursor_launch_links_follow_cards_through_rollback_and_archive() {
        let mut c = Conversation::default();
        let spawn = |id: &str, tool: &str| {
            json!({"sessionUpdate": "subagent_update", "sessionId": id,
            "_meta": {"openidea": {"announce": true}, "cursor": {"toolCallId": tool}}})
        };
        let tool = |id: &str| json!({"sessionUpdate": "tool_call", "toolCallId": id});
        c.apply(None, &spawn("child", "a"), 1.0);
        c.apply(Some("child"), &tool("inner"), 2.0);
        c.apply(None, &spawn("other", "b"), 3.0);
        c.truncate(1);
        assert!(c.apply(None, &tool("a"), 4.0).is_empty());
        assert_eq!(c.apply(None, &tool("b"), 5.0), [(None, 1)]);
        assert_eq!(c.owner(Some("other")), None);

        c.archive_session();
        let AgentEntry::Subagent { id: archived, .. } = card(&c, &None, 0) else { panic!() };
        assert_ne!(archived, "child");
        assert_eq!(c.apply(None, &tool("a"), 6.0), [(None, 2)]);
        assert_eq!(c.apply(None, &spawn("child", "a"), 7.0), [(None, 2)]);
        assert!(matches!(card(&c, &Some(archived), 0), AgentEntry::Tool { id, .. } if id == "inner"));
        assert!(c.timeline(&Some("child".into())).unwrap().entries.is_empty());
    }

    #[test]
    fn repeated_announcements_only_fill_missing_card_details() {
        let mut c = Conversation::default();
        let mut spawn = json!({"sessionUpdate": "subagent_update", "sessionId": "child",
            "title": "", "state": {"state": "running"}, "_meta": {"openidea": {"announce": true}}});
        c.apply(None, &spawn, 1.0);
        let failed = json!({"sessionUpdate": "subagent_update", "sessionId": "child",
            "state": {"state": "idle", "stopReason": "error", "error": {"message": "offline"}}});
        c.apply(None, &failed, 2.0);
        spawn["title"] = json!("Explore");
        spawn["description"] = json!("Find tests");
        c.apply(None, &spawn, 3.0);
        spawn["title"] = json!("Other");
        spawn["description"] = json!("Other task");
        c.apply(None, &spawn, 4.0);
        assert!(matches!(c.main.entries.as_slice(), [AgentEntry::Subagent {
            title: Some(title), description: Some(description), status: AgentSubagentStatus::Failed,
            error: Some(error), ended_ms: Some(ended), ..
        }] if title == "Explore" && description == "Find tests" && error == "offline" && *ended == 2.0));
        let running = json!({"sessionUpdate": "subagent_update", "sessionId": "child", "state": {"state": "running"}});
        c.apply(None, &running, 5.0);
        assert!(matches!(
            c.main.entries.as_slice(),
            [AgentEntry::Subagent { status: AgentSubagentStatus::Running, error: None, ended_ms: None, .. }]
        ));
    }

    /// Claude Code's Agent tool, as `claude-agent-acp` reports it to a client with subagent sessions.
    #[test]
    fn a_subagent_gets_a_card_in_its_parent_and_its_own_timeline() {
        let mut c = Conversation::default();
        let sub = Some("child".to_owned());
        let announce = json!({"sessionUpdate": "subagent_update", "sessionId": "child", "title": "Explore",
            "description": "Find the parser", "capabilities": {"cancel": {}}, "state": {"state": "running"}});
        assert_eq!(c.apply(Some("root"), &announce, 10.0), vec![(None, 0)]);
        // The launch prompt: the parent's outgoing view, then the child's incoming one.
        let prompt = json!({"sessionUpdate": "session_message", "messageId": "toolu_1",
            "senderSessionId": "root", "recipientSessionId": "child",
            "content": [{"type": "text", "text": "Look for it"}]});
        assert_eq!(c.apply(Some("root"), &prompt, 11.0), vec![(None, 0)]);
        assert_eq!(c.apply(Some("child"), &prompt, 11.0), vec![(sub.clone(), 0)]);
        assert_eq!(card(&c, &sub, 0), AgentEntry::Message { incoming: true, text: "Look for it".into() });

        // The child's own work stays out of the parent's timeline; its card follows it.
        c.apply(
            Some("child"),
            &json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hm"}}),
            12.0,
        );
        let changed = c.apply(
            Some("child"),
            &json!({"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Read lib.rs", "kind": "read", "status": "in_progress"}),
            12.0,
        );
        assert_eq!(changed, vec![(sub.clone(), 2), (None, 0)]);
        assert_eq!(c.main.entries.len(), 1);
        // Settings of the child session don't touch the task.
        assert_eq!(c.owner(Some("child")), sub);
        assert_eq!(c.owner(Some("root")), None);

        let done = json!({"sessionUpdate": "subagent_update", "sessionId": "child", "state": {"state": "idle", "stopReason": "end_turn"}});
        let changed = c.apply(Some("root"), &done, 20.0);
        // Its tool calls left open are settled when it stops.
        assert_eq!(changed, vec![(None, 0), (sub.clone(), 2)]);
        let reply = json!({"sessionUpdate": "session_message", "messageId": "toolu_1:reply", "senderSessionId": "child",
            "recipientSessionId": "root", "content": [{"type": "text", "text": "In "}, {"type": "text", "text": "parser.rs"}]});
        c.apply(Some("root"), &reply, 20.0);
        assert_eq!(
            c.main.entries[0],
            AgentEntry::Subagent {
                id: "child".into(),
                title: Some("Explore".into()),
                description: Some("Find the parser".into()),
                status: AgentSubagentStatus::Done,
                error: None,
                prompt: Some("Look for it".into()),
                reply: Some("In \nparser.rs".into()),
                tools: 1,
                activity: Some("Read lib.rs".into()),
                model: None,
                context: None,
                started_ms: 10.0,
                ended_ms: Some(20.0),
                cancellable: true,
            }
        );
        assert_eq!(c.label("child").as_deref(), Some("Explore"));
    }

    fn child_state(state: &str) -> Value {
        json!({"sessionUpdate": "subagent_update", "sessionId": "child", "state": {"state": state}})
    }

    #[test]
    fn a_resumed_subagent_starts_a_new_message() {
        let mut c = Conversation::default();
        for text in ["one", "two"] {
            c.apply(Some("root"), &child_state("running"), 1.0);
            c.apply(
                Some("child"),
                &json!({"sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": text}}),
                2.0,
            );
            c.apply(Some("root"), &child_state("idle"), 3.0);
        }
        assert_eq!(
            c.timeline(&Some("child".into())).unwrap().entries,
            [
                AgentEntry::Agent { text: "one".into(), sent_ms: Some(2.0) },
                AgentEntry::Agent { text: "two".into(), sent_ms: Some(2.0) },
            ]
        );
    }

    #[test]
    fn a_second_session_message_replaces_the_reply_on_the_card() {
        let mut c = Conversation::default();
        for text in ["one", "two"] {
            c.apply(Some("root"), &child_state("running"), 1.0);
            c.apply(Some("root"), &child_state("idle"), 2.0);
            let reply = json!({"sessionUpdate": "session_message", "messageId": "child:reply",
                "senderSessionId": "child", "recipientSessionId": "root", "content": [{"type": "text", "text": text}]});
            c.apply(Some("root"), &reply, 2.0);
            let AgentEntry::Subagent { reply, .. } = card(&c, &None, 0) else { panic!() };
            assert_eq!(reply.as_deref(), Some(text));
        }
    }

    #[test]
    fn a_resumed_subagent_keeps_its_start_time_and_settles_on_restart() {
        for restart in [false, true] {
            let mut c = Conversation::default();
            c.apply(Some("root"), &child_state("running"), 10.0);
            c.apply(Some("root"), &child_state("idle"), 20.0);
            c.apply(Some("root"), &child_state("running"), 30.0);
            assert!(matches!(card(&c, &None, 0), AgentEntry::Subagent { ended_ms: None, .. }));
            let expected = if restart {
                c.settle(40.0);
                AgentSubagentStatus::Cancelled
            } else {
                c.apply(Some("root"), &child_state("idle"), 40.0);
                AgentSubagentStatus::Done
            };
            let AgentEntry::Subagent { status, started_ms, ended_ms, .. } = card(&c, &None, 0) else { panic!() };
            assert_eq!((status, started_ms, ended_ms), (expected, 10.0, Some(40.0)));
        }
    }

    #[test]
    fn nested_subagents_and_failures() {
        let mut c = Conversation::default();
        c.apply(
            None,
            &json!({"sessionUpdate": "subagent_update", "sessionId": "a", "state": {"state": "running"}}),
            1.0,
        );
        c.apply(
            Some("a"),
            &json!({"sessionUpdate": "subagent_update", "sessionId": "b", "description": "deeper"}),
            2.0,
        );
        let a = Some("a".to_owned());
        assert!(matches!(card(&c, &a, 0), AgentEntry::Subagent { ref id, .. } if id == "b"));
        let failed = json!({"sessionUpdate": "subagent_update", "sessionId": "b",
            "state": {"state": "idle", "stopReason": "error", "error": {"code": -32603, "message": "boom"}}});
        assert_eq!(c.apply(Some("a"), &failed, 3.0), vec![(a.clone(), 0)]);
        assert!(matches!(card(&c, &a, 0),
            AgentEntry::Subagent { status: AgentSubagentStatus::Failed, error: Some(ref e), ended_ms: Some(3.0), .. } if e == "boom"));

        // Saved and restored, then the agent is gone: what still works is stopped.
        let mut c = Conversation::restore(c.main.entries.clone(), c.saved_subagents());
        c.apply(
            Some("a"),
            &json!({"sessionUpdate": "tool_call", "toolCallId": "t", "title": "Run", "status": "in_progress"}),
            4.0,
        );
        let settled = c.settle(9.0);
        assert_eq!(settled, vec![(None, 0), (a.clone(), 1)]);
        assert!(matches!(c.main.entries[0], AgentEntry::Subagent { status: AgentSubagentStatus::Cancelled, .. }));
        assert!(matches!(card(&c, &a, 1), AgentEntry::Tool { status: AgentToolStatus::Failed, .. }));
    }

    #[test]
    fn shared_replay_keeps_local_prompts_and_extends_the_last_thought() {
        let thought =
            |text: &str| json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": text}});
        let mut old = Conversation::default();
        old.apply_replayed(
            None,
            &json!({"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "/goal ship"}}),
            1.0,
        );
        old.apply_replayed(None, &thought("Great."), 2.0);
        if let AgentEntry::User { sent_ms, .. } = &mut old.main.entries[0] {
            *sent_ms = Some(100.0);
        }
        if let AgentEntry::Thought { started_ms, .. } = &mut old.main.entries[1] {
            *started_ms = Some(200.0);
        }
        let mut replay = Conversation::default();
        replay.apply_replayed(None, &thought("Great. More"), 3.0);
        replay.apply_replayed(
            None,
            &json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Done"}}),
            4.0,
        );
        let changed = old.sync_shared_replay(&replay).unwrap();
        assert_eq!(changed, vec![(None, 1), (None, 2)]);
        assert!(matches!(
            &old.main.entries[0],
            AgentEntry::User { text, sent_ms: Some(100.0), .. } if text == "/goal ship"
        ));
        assert!(matches!(
            &old.main.entries[1],
            AgentEntry::Thought { text, started_ms: Some(200.0) } if text == "Great. More"
        ));
        assert!(matches!(&old.main.entries[2], AgentEntry::Agent { text, .. } if text == "Done"));

        let before = old.main.entries.clone();
        let mut conflicting = Conversation::default();
        conflicting.apply_replayed(None, &thought("Something else"), 5.0);
        assert!(old.sync_shared_replay(&conflicting).is_none());
        assert_eq!(old.main.entries, before);
    }
}
