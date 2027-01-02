//! Pure translations between Copilot headless JSON-RPC payloads (`session.event`,
//! permissions, slash commands, MCP servers) and ACP v1.

use crate::LIMITS_UPDATE;
use crate::model::{AgentContextCategory, AgentContextUsage};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

const MAX_OUTPUT: usize = 64 * 1024;
const NANO_AIU_PER_CREDIT: f64 = 1_000_000_000.0;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct UsageSnapshot {
    pub current_tokens: u32,
    pub token_limit: u32,
    pub system_tokens: Option<u32>,
    pub tool_definitions_tokens: Option<u32>,
    pub conversation_tokens: Option<u32>,
}

#[derive(Default)]
pub(super) struct EventTranslator {
    /// Assistant message IDs that already streamed deltas, so final `assistant.message` won't duplicate them.
    streamed_messages: HashSet<String>,
    /// Tool call metadata captured on `tool.execution_start`, keyed by `toolCallId`.
    tools: HashMap<String, ToolInfo>,
    /// In-flight `task_complete` tool calls (`toolCallId` → `(target_session, summary_arg)`),
    /// suppressed from the tool timeline so autopilot summaries render as agent messages.
    task_complete_calls: HashMap<String, (String, Option<String>)>,
    /// Fallback `task_complete` summary per session when `session.task_complete` omits `summary`.
    pending_task_complete: HashMap<String, String>,
    /// Last visible assistant message per session, for deduplicating completion summaries.
    tail_agent_text: HashMap<String, String>,
    /// Subagents started in this session (`toolCallId` → subagent session id).
    subagents: HashMap<String, String>,
    /// A subagent's own events (`agentId`) routed to its card (`agentId` → card session id).
    agent_sessions: HashMap<String, String>,
    /// Background `task` calls whose launch returned while their subagent still runs.
    background_subagents: HashSet<String>,
    /// Subagent cards (`sessionId`) that already received a final state.
    finished_subagents: HashSet<String>,
    /// Subagent cards (`sessionId`) that already recorded their final reply.
    replied_subagents: HashSet<String>,
    /// Last reported prompt token count, used when updating context size.
    pub last_used_tokens: Option<u32>,
    /// Last reported `session.usage_info` / compaction breakdown, used as fallback when RPC metadata is absent.
    pub last_usage_snapshot: Option<UsageSnapshot>,
    /// Accumulated session AI-credit spend in nano-AIU (across main agent and subagents).
    total_nano_aiu: f64,
    has_nano_aiu: bool,
}

#[derive(Clone, Debug)]
struct ToolInfo {
    kind: &'static str,
    title: String,
    locations: Vec<Value>,
    output: String,
    diffs: Vec<Value>,
}

/// An ACP notification `(session_id, update)` produced from a Copilot `session.event`.
pub(super) struct Translated {
    pub updates: Vec<(String, Value)>,
    pub terminal: Option<TurnTerminal>,
    /// Main-session title reported by `session.title_changed`, kept separate so the shim
    /// can drop raw-prompt echoes and track whether the session already has a genuine title.
    pub title_changed: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum TurnTerminal {
    Idle { aborted: bool },
    Error { message: String, data: Option<Value> },
}

impl EventTranslator {
    pub fn reset_turn(&mut self) {
        self.streamed_messages.clear();
        self.task_complete_calls.clear();
        self.pending_task_complete.clear();
        self.tail_agent_text.clear();
    }

    /// The card session a subagent's own events belong to, learned from the parent `task` call
    /// (`parentToolCallId`) or from an earlier event of the same agent (`agentId`).
    fn subagent_session(&mut self, main_session: &str, agent: &str, parent_call: Option<&str>) -> (String, bool) {
        let known = self.agent_sessions.get(agent).cloned();
        let (session, learned) = match (parent_call.and_then(|call| self.subagents.get(call).cloned()), known) {
            (Some(sub), previous) => (sub.clone(), previous.as_deref() != Some(sub.as_str())),
            (None, Some(sub)) => (sub, false),
            (None, None) => match parent_call {
                Some(call) => (format!("{main_session}:task:{call}"), true),
                None => (format!("{main_session}:sub:{agent}"), true),
            },
        };
        if learned {
            self.agent_sessions.insert(agent.to_owned(), session.clone());
        }
        (session, learned)
    }

    /// The session an event's updates belong to: a subagent's card for its own events,
    /// the main session otherwise. Announces a card when it learns a new `agentId` mapping.
    fn route_session(&mut self, main_session: &str, event: &Value, out: &mut Translated) -> String {
        let data = event.get("data").unwrap_or(&Value::Null);
        let agent_id = str_of(event, "agentId").filter(|s| !s.is_empty());
        let parent_call = data.get("parentToolCallId").and_then(Value::as_str).filter(|s| !s.is_empty());
        match agent_id {
            Some(agent) => {
                let (session, learned) = self.subagent_session(main_session, agent, parent_call);
                if learned {
                    out.updates.push((
                        main_session.to_owned(),
                        json!({
                            "sessionUpdate": "subagent_update",
                            "sessionId": session,
                            "_meta": { "openidea": { "agentId": agent } },
                        }),
                    ));
                }
                session
            }
            None => parent_call
                .and_then(|call| self.subagents.get(call).cloned())
                .unwrap_or_else(|| main_session.to_owned()),
        }
    }

    /// Records a subagent's `agentId` on its card when the launch result names it.
    fn link_subagent_agent(&mut self, main_session: &str, call_id: &str, agent: &str, out: &mut Translated) {
        let Some(sub) = self.subagents.get(call_id).cloned() else { return };
        if self.agent_sessions.get(agent).is_some_and(|known| known == &sub) {
            return;
        }
        self.agent_sessions.insert(agent.to_owned(), sub.clone());
        out.updates.push((
            main_session.to_owned(),
            json!({
                "sessionUpdate": "subagent_update",
                "sessionId": sub,
                "_meta": { "openidea": { "agentId": agent } },
            }),
        ));
    }

    /// The card session of the subagent a `subagent.*` lifecycle event belongs to.
    fn lifecycle_subagent(&self, data: &Value, agent_id: Option<&str>) -> Option<String> {
        if let Some(call) = str_of(data, "toolCallId").filter(|s| !s.is_empty())
            && let Some(sub) = self.subagents.get(call)
        {
            return Some(sub.clone());
        }
        agent_id
            .and_then(|agent| self.agent_sessions.get(agent))
            .or_else(|| str_of(data, "agentId").and_then(|agent| self.agent_sessions.get(agent)))
            .cloned()
    }

    /// Gives subagent `sub_id` its final state, and records its final reply once.
    fn finish_subagent(
        &mut self,
        main_session: &str,
        sub_id: &str,
        state: Value,
        reply: Option<&str>,
        out: &mut Translated,
    ) {
        if self.finished_subagents.insert(sub_id.to_owned()) {
            out.updates.push((
                main_session.to_owned(),
                json!({ "sessionUpdate": "subagent_update", "sessionId": sub_id, "state": state }),
            ));
        }
        if let Some(reply) = reply.filter(|r| !r.trim().is_empty())
            && self.replied_subagents.insert(sub_id.to_owned())
        {
            out.updates.push((
                main_session.to_owned(),
                subagent_message(&format!("{sub_id}:reply"), sub_id, main_session, reply),
            ));
        }
    }

    pub fn tail_reply(&self, session: &str) -> &str {
        self.tail_agent_text.get(session).map(String::as_str).unwrap_or("")
    }

    pub fn set_total_nano_aiu(&mut self, nano_aiu: f64) {
        if nano_aiu.is_finite() && nano_aiu > 0.0 {
            self.total_nano_aiu = nano_aiu;
            self.has_nano_aiu = true;
        }
    }

    pub fn record_snapshot(&mut self, snapshot: UsageSnapshot) {
        self.last_used_tokens = Some(snapshot.current_tokens);
        self.last_usage_snapshot = Some(snapshot);
    }

    pub fn usage_update(&self, used: u32, size: u32) -> Value {
        let mut update = json!({ "sessionUpdate": "usage_update", "used": used, "size": size });
        if self.has_nano_aiu && self.total_nano_aiu > 0.0 {
            update["cost"] = json!({
                "amount": self.total_nano_aiu / NANO_AIU_PER_CREDIT,
                "currency": "credits",
            });
        }
        update
    }

    pub fn translate(&mut self, main_session: &str, event: &Value, fallback_limit: Option<u32>) -> Translated {
        let mut out = Translated { updates: Vec::new(), terminal: None, title_changed: None };
        let event_type = str_of(event, "type").unwrap_or_default();
        let data = event.get("data").unwrap_or(&Value::Null);
        let agent_id = str_of(event, "agentId").filter(|s| !s.is_empty());
        let target_session = if matches!(
            event_type,
            "assistant.turn_start"
                | "assistant.reasoning_delta"
                | "assistant.message_delta"
                | "assistant.message"
                | "tool.execution_start"
                | "tool.execution_partial_result"
                | "tool.shell_output"
                | "tool.execution_complete"
                | "session.task_complete"
        ) {
            self.route_session(main_session, event, &mut out)
        } else {
            main_session.to_owned()
        };

        match event_type {
            "assistant.turn_start" => {
                self.pending_task_complete.remove(&target_session);
            }
            "assistant.reasoning_delta" => {
                let delta = str_of(data, "deltaContent").or_else(|| str_of(data, "content")).unwrap_or_default();
                if !delta.is_empty() {
                    self.tail_agent_text.remove(&target_session);
                    out.updates.push((
                        target_session,
                        json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": delta } }),
                    ));
                }
            }
            "assistant.message_delta" => {
                let nested = data.get("parentToolCallId").and_then(Value::as_str).is_some_and(|s| !s.is_empty());
                if nested && agent_id.is_none() && target_session == main_session {
                    return out;
                }
                let delta = str_of(data, "deltaContent").unwrap_or_default();
                if !delta.is_empty() {
                    let tail = self.tail_agent_text.entry(target_session.clone()).or_default();
                    if let Some(mid) = str_of(data, "messageId")
                        && self.streamed_messages.insert(mid.to_owned())
                    {
                        tail.clear();
                    }
                    tail.push_str(delta);
                    out.updates.push((
                        target_session,
                        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": delta } }),
                    ));
                }
            }
            "assistant.message" => {
                let nested = data.get("parentToolCallId").and_then(Value::as_str).is_some_and(|s| !s.is_empty());
                if nested && agent_id.is_none() && target_session == main_session {
                    return out;
                }
                let already = str_of(data, "messageId").is_some_and(|mid| self.streamed_messages.contains(mid));
                if !already && let Some(content) = str_of(data, "content").filter(|c| !c.is_empty()) {
                    self.tail_agent_text.insert(target_session.clone(), content.to_owned());
                    out.updates.push((
                        target_session,
                        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": content } }),
                    ));
                }
            }
            "tool.execution_start" => {
                let tool_name = str_of(data, "toolName").unwrap_or_default();
                if matches!(tool_name, "report_intent" | "tool_search_tool" | "tool_search_tool_regex") {
                    return out;
                }
                let Some(call_id) = str_of(data, "toolCallId").filter(|s| !s.is_empty()) else { return out };
                let args = data.get("arguments").unwrap_or(&Value::Null);
                if tool_name == "task_complete" && mcp_server_name(data).is_none() {
                    let summary = str_of(args, "summary").filter(|s| !s.trim().is_empty()).map(str::to_owned);
                    self.task_complete_calls.insert(call_id.to_owned(), (target_session, summary));
                    return out;
                }
                if tool_name == "task" && agent_id.is_none() {
                    self.tail_agent_text.remove(main_session);
                    let sub_id = format!("{main_session}:task:{call_id}");
                    if str_of(args, "mode").is_some_and(|m| m.eq_ignore_ascii_case("background")) {
                        self.background_subagents.insert(call_id.to_owned());
                    }
                    self.subagents.insert(call_id.to_owned(), sub_id.clone());
                    let title = str_of(args, "name").or_else(|| str_of(args, "agent_type")).unwrap_or("Subagent");
                    let desc = str_of(args, "description");
                    let prompt = str_of(args, "prompt");
                    out.updates.push((
                        main_session.to_owned(),
                        json!({
                            "sessionUpdate": "subagent_update",
                            "sessionId": sub_id,
                            "title": title,
                            "description": desc,
                            "state": { "state": "running" },
                        }),
                    ));
                    if let Some(prompt) = prompt.filter(|p| !p.is_empty()) {
                        out.updates
                            .push((main_session.to_owned(), subagent_message(call_id, main_session, &sub_id, prompt)));
                    }
                    return out;
                }
                self.tail_agent_text.remove(&target_session);
                let info = describe_tool(tool_name, args);
                let mut update = json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": call_id,
                    "title": info.title,
                    "kind": info.kind,
                    "status": "in_progress",
                    "_meta": { "openidea": { "attribution": copilot_tool_attribution(tool_name, data, args) } },
                });
                if info.kind == "execute" {
                    update["rawInput"] = args.clone();
                }
                if !info.locations.is_empty() {
                    update["locations"] = Value::Array(info.locations.clone());
                }
                if !info.diffs.is_empty() {
                    update["content"] = Value::Array(info.diffs.clone());
                }
                self.tools.insert(call_id.to_owned(), info);
                out.updates.push((target_session, update));
            }
            "tool.execution_partial_result" | "tool.shell_output" => {
                let Some(call_id) = str_of(data, "toolCallId") else { return out };
                let chunk = str_of(data, "partialOutput")
                    .or_else(|| str_of(data, "output"))
                    .or_else(|| str_of(data, "chunk"))
                    .unwrap_or_default();
                if chunk.is_empty() {
                    return out;
                }
                if let Some(info) = self.tools.get_mut(call_id) {
                    info.output.push_str(chunk);
                    trim_tail(&mut info.output);
                    let content = tool_content(&info.output, &info.diffs);
                    out.updates.push((
                        target_session,
                        json!({
                            "sessionUpdate": "tool_call_update",
                            "toolCallId": call_id,
                            "content": content,
                        }),
                    ));
                }
            }
            "tool.execution_complete" => {
                let Some(call_id) = str_of(data, "toolCallId") else { return out };
                let success = data.get("success").and_then(Value::as_bool).unwrap_or(true);
                if let Some((session, summary_arg)) = self.task_complete_calls.remove(call_id) {
                    if success && let Some(summary) = summary_arg {
                        self.pending_task_complete.insert(session, summary);
                    } else {
                        self.pending_task_complete.remove(&session);
                    }
                    return out;
                }
                let result_text = extract_tool_result_text(data);
                if let Some(sub_id) = self.subagents.get(call_id).cloned() {
                    if success && self.background_subagents.contains(call_id) {
                        // The launch returned; the subagent keeps working until it reports completion.
                        if let Some(agent) = extract_subagent_agent(data) {
                            self.link_subagent_agent(main_session, call_id, &agent, &mut out);
                        }
                        return out;
                    }
                    let state = if success {
                        json!({ "state": "idle", "stopReason": "end_turn" })
                    } else {
                        subagent_failed(result_text.as_deref())
                    };
                    let reply = if success { result_text.as_deref() } else { None };
                    self.finish_subagent(main_session, &sub_id, state, reply, &mut out);
                    return out;
                }
                let Some(mut info) = self.tools.remove(call_id) else { return out };
                if info.output.is_empty()
                    && let Some(t) = result_text
                    && info.kind != "edit"
                {
                    info.output = t;
                    trim_tail(&mut info.output);
                }
                let mut update = json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": call_id,
                    "status": if success { "completed" } else { "failed" },
                });
                let content = tool_content(&info.output, &info.diffs);
                if !content.is_empty() {
                    update["content"] = Value::Array(content);
                }
                out.updates.push((target_session, update));
            }
            "subagent.started" => {
                if let Some(call_id) = str_of(data, "toolCallId").filter(|s| !s.is_empty()) {
                    self.tail_agent_text.remove(main_session);
                    let sub_id = self
                        .subagents
                        .entry(call_id.to_owned())
                        .or_insert_with(|| format!("{main_session}:task:{call_id}"))
                        .clone();
                    // A message can start a finished subagent again; its next end counts.
                    self.finished_subagents.remove(&sub_id);
                    let linked = agent_id
                        .filter(|s| !s.is_empty())
                        .or_else(|| str_of(data, "agentId").filter(|s| !s.is_empty()))
                        .or_else(|| str_of(data, "agent_id").filter(|s| !s.is_empty()));
                    if let Some(agent) = linked {
                        self.agent_sessions.insert(agent.to_owned(), sub_id.clone());
                    }
                    let title = str_of(data, "agentDisplayName").or_else(|| str_of(data, "agentName"));
                    let desc = str_of(data, "agentDescription");
                    let mut update = json!({
                        "sessionUpdate": "subagent_update",
                        "sessionId": sub_id,
                        "state": { "state": "running" },
                    });
                    if let Some(title) = title {
                        update["title"] = json!(title);
                    }
                    if let Some(desc) = desc {
                        update["description"] = json!(desc);
                    }
                    if let Some(agent) = linked {
                        update["_meta"] = json!({ "openidea": { "agentId": agent } });
                    }
                    out.updates.push((main_session.to_owned(), update));
                }
            }
            "subagent.completed" => {
                if let Some(sub_id) = self.lifecycle_subagent(data, agent_id) {
                    let failure = str_of(data, "error")
                        .filter(|e| !e.is_empty())
                        .or_else(|| data.pointer("/error/message").and_then(Value::as_str).filter(|e| !e.is_empty()));
                    let failed = data.get("success").and_then(Value::as_bool) == Some(false) || failure.is_some();
                    let (state, reply) = if failed {
                        (subagent_failed(failure), None)
                    } else {
                        let stop_reason = str_of(data, "stopReason").filter(|s| !s.is_empty()).unwrap_or("end_turn");
                        let state = json!({ "state": "idle", "stopReason": stop_reason });
                        (state, extract_tool_result_text(data))
                    };
                    self.finish_subagent(main_session, &sub_id, state, reply.as_deref(), &mut out);
                }
            }
            "subagent.failed" => {
                if let Some(sub_id) = self.lifecycle_subagent(data, agent_id) {
                    let message = str_of(data, "error")
                        .filter(|e| !e.is_empty())
                        .or_else(|| data.pointer("/error/message").and_then(Value::as_str))
                        .or_else(|| str_of(data, "message"));
                    self.finish_subagent(main_session, &sub_id, subagent_failed(message), None, &mut out);
                }
            }
            "session.title_changed" if agent_id.is_none() => {
                out.title_changed = str_of(data, "title").map(str::trim).filter(|t| !t.is_empty()).map(str::to_owned);
            }
            "session.usage_info" => {
                let used = u32_of(data, "currentTokens");
                let limit = u32_of(data, "tokenLimit").filter(|&n| n > 0).or(fallback_limit);
                if let (Some(used), Some(size)) = (used, limit) {
                    self.record_snapshot(UsageSnapshot {
                        current_tokens: used,
                        token_limit: size,
                        system_tokens: u32_of(data, "systemTokens"),
                        tool_definitions_tokens: u32_of(data, "toolDefinitionsTokens"),
                        conversation_tokens: u32_of(data, "conversationTokens"),
                    });
                    out.updates.push((main_session.to_owned(), self.usage_update(used, size)));
                }
            }
            "assistant.usage" => {
                let added_credits = data
                    .pointer("/copilotUsage/totalNanoAiu")
                    .and_then(Value::as_f64)
                    .filter(|n| n.is_finite() && *n > 0.0);
                if let Some(nano_aiu) = added_credits {
                    self.total_nano_aiu += nano_aiu;
                    self.has_nano_aiu = true;
                }
                if agent_id.is_none() {
                    let used = u32_of(data, "inputTokens").or(self.last_used_tokens);
                    let size = self
                        .last_usage_snapshot
                        .as_ref()
                        .map(|s| s.token_limit)
                        .filter(|&s| s > 0)
                        .or(fallback_limit.filter(|&s| s > 0));
                    if let (Some(used), Some(size)) = (used, size) {
                        self.last_used_tokens = Some(used);
                        out.updates.push((main_session.to_owned(), self.usage_update(used, size)));
                    }
                } else if added_credits.is_some()
                    && let (Some(used), Some(size)) = (
                        self.last_used_tokens,
                        self.last_usage_snapshot
                            .as_ref()
                            .map(|s| s.token_limit)
                            .filter(|&s| s > 0)
                            .or(fallback_limit.filter(|&s| s > 0)),
                    )
                {
                    out.updates.push((main_session.to_owned(), self.usage_update(used, size)));
                }
                if let Some(limits) = quota_limits(data.get("quotaSnapshots")) {
                    out.updates.push((main_session.to_owned(), limits));
                }
            }
            "session.compaction_complete" if agent_id.is_none() => {
                if data.get("success").and_then(Value::as_bool) == Some(true) {
                    let used = u32_of(data, "postCompactionTokens");
                    let size = u32_of(data, "tokenLimit")
                        .filter(|&n| n > 0)
                        .or_else(|| self.last_usage_snapshot.as_ref().map(|s| s.token_limit).filter(|&n| n > 0))
                        .or(fallback_limit.filter(|&n| n > 0));
                    if let (Some(used), Some(size)) = (used, size) {
                        self.record_snapshot(UsageSnapshot {
                            current_tokens: used,
                            token_limit: size,
                            system_tokens: u32_of(data, "systemTokens"),
                            tool_definitions_tokens: u32_of(data, "toolDefinitionsTokens"),
                            conversation_tokens: u32_of(data, "conversationTokens"),
                        });
                        out.updates.push((main_session.to_owned(), self.usage_update(used, size)));
                    }
                }
            }
            "session.task_complete" => {
                let fallback = self.pending_task_complete.remove(&target_session);
                let outcome = str_of(data, "outcome");
                let success = data.get("success").and_then(Value::as_bool);
                // Ignore completions rejected by the reviewer (`continue`) or legacy failed calls.
                if outcome == Some("continue") || (outcome.is_none() && success == Some(false)) {
                    return out;
                }
                let mut summary =
                    str_of(data, "summary").filter(|s| !s.trim().is_empty()).map(str::to_owned).or(fallback);
                if summary.is_none() && outcome == Some("blocked") {
                    summary = str_of(data, "reason").filter(|s| !s.trim().is_empty()).map(str::to_owned);
                }
                if let Some(text) = summary {
                    let chunk = match self.tail_agent_text.remove(&target_session) {
                        Some(tail) if tail.trim() == text.trim() => None,
                        Some(tail) if !tail.trim().is_empty() => Some(format!("\n\n{text}")),
                        _ => Some(text.clone()),
                    };
                    self.tail_agent_text.insert(target_session.clone(), text);
                    if let Some(chunk) = chunk {
                        out.updates.push((
                            target_session,
                            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": chunk } }),
                        ));
                    }
                }
            }
            "assistant.idle" | "session.idle" if agent_id.is_none() => {
                let mode = str_of(data, "mode").unwrap_or_default();
                if mode != "autopilot" {
                    let aborted = data.get("aborted").and_then(Value::as_bool).unwrap_or(false);
                    out.terminal = Some(TurnTerminal::Idle { aborted });
                }
            }
            "session.autopilot_stopped" if agent_id.is_none() => {
                let reason = str_of(data, "reason").unwrap_or_default();
                if reason == "error" {
                    out.terminal = Some(TurnTerminal::Error { message: "Autopilot request failed".into(), data: None });
                } else {
                    out.terminal = Some(TurnTerminal::Idle { aborted: reason == "aborted" });
                }
            }
            "session.error" if agent_id.is_none() => {
                let message = str_of(data, "message").unwrap_or("Copilot reported an error.").to_owned();
                out.terminal = Some(TurnTerminal::Error { message, data: Some(data.clone()) });
            }
            _ => {}
        }
        out
    }

    /// Translates one persisted Copilot event returned by `session.getMessages`. The live
    /// event stream omits historical user messages and emits reasoning deltas, while the
    /// persisted form has complete user and assistant messages.
    pub fn translate_history(&mut self, main_session: &str, event: &Value, fallback_limit: Option<u32>) -> Translated {
        let event_type = str_of(event, "type").unwrap_or_default();
        let data = event.get("data").unwrap_or(&Value::Null);
        if event_type == "user.message" {
            self.reset_turn();
            let Some(text) = str_of(data, "content").map(str::trim).filter(|text| !text.is_empty()) else {
                return Translated { updates: Vec::new(), terminal: None, title_changed: None };
            };
            let mut out = Translated { updates: Vec::new(), terminal: None, title_changed: None };
            let target_session = self.route_session(main_session, event, &mut out);
            out.updates.push((
                target_session,
                json!({
                    "sessionUpdate": "user_message_chunk",
                    "content": { "type": "text", "text": text },
                }),
            ));
            return out;
        }

        let history_reasoning = (event_type == "assistant.message"
            && !(data.get("parentToolCallId").and_then(Value::as_str).is_some() && str_of(event, "agentId").is_none()))
        .then(|| str_of(data, "reasoningText").map(str::trim).filter(|text| !text.is_empty()))
        .flatten();
        let Some(reasoning) = history_reasoning else {
            return self.translate(main_session, event, fallback_limit);
        };

        let mut out = Translated { updates: Vec::new(), terminal: None, title_changed: None };
        let target_session = self.route_session(main_session, event, &mut out);
        self.tail_agent_text.remove(&target_session);
        let mut translated = self.translate(main_session, event, fallback_limit);
        translated.updates.insert(
            0,
            (
                target_session,
                json!({
                    "sessionUpdate": "agent_thought_chunk",
                    "content": { "type": "text", "text": reasoning },
                }),
            ),
        );
        out.updates.extend(translated.updates);
        out.terminal = translated.terminal;
        out.title_changed = translated.title_changed;
        out
    }
}

fn describe_tool(name: &str, args: &Value) -> ToolInfo {
    let mut locations = Vec::new();
    let mut diffs = Vec::new();
    if let Some(p) = str_of(args, "path").or_else(|| str_of(args, "filePath")).filter(|p| !p.is_empty()) {
        locations.push(json!({ "path": p }));
    }
    let (kind, title) = match name {
        "bash" | "powershell" | "shell" => {
            let cmd = str_of(args, "command").or_else(|| str_of(args, "description")).unwrap_or("Run command");
            ("execute", cmd.to_owned())
        }
        "view" | "read_file" => {
            let label = str_of(args, "path")
                .and_then(|p| Path::new(p).file_name().and_then(|n| n.to_str()))
                .unwrap_or("Read file");
            ("read", format!("Read {label}"))
        }
        "grep" | "glob" | "semantic_search" => {
            let pat = str_of(args, "pattern").or_else(|| str_of(args, "query")).unwrap_or(name);
            ("search", format!("Search {pat}"))
        }
        "edit" => {
            let path = str_of(args, "path").unwrap_or_default();
            let old = str_of(args, "old_str").unwrap_or_default();
            let new = str_of(args, "new_str").unwrap_or_default();
            if !path.is_empty() {
                diffs.push(json!({ "type": "diff", "path": path, "oldText": old, "newText": new }));
            }
            let label = Path::new(path).file_name().and_then(|n| n.to_str()).unwrap_or("file");
            ("edit", format!("Edit {label}"))
        }
        "create" => {
            let path = str_of(args, "path").unwrap_or_default();
            let new = str_of(args, "file_text").unwrap_or_default();
            if !path.is_empty() {
                diffs.push(json!({ "type": "diff", "path": path, "oldText": "", "newText": new, "wholeFile": true }));
            }
            let label = Path::new(path).file_name().and_then(|n| n.to_str()).unwrap_or("file");
            ("edit", format!("Create {label}"))
        }
        "web_fetch" => {
            let url = str_of(args, "url").unwrap_or("URL");
            ("fetch", format!("Fetch {url}"))
        }
        "skill" => {
            let skill = str_of(args, "skill").unwrap_or("skill");
            ("other", format!("Load skill: {skill}"))
        }
        "read_agent" => {
            let agent = str_of(args, "agent_id").or_else(|| str_of(args, "agentId")).unwrap_or("agent");
            ("other", format!("Read agent {agent}"))
        }
        "write_agent" => {
            let agent = str_of(args, "agent_id").or_else(|| str_of(args, "agentId")).unwrap_or("agent");
            ("other", format!("Message agent {agent}"))
        }
        "list_agents" => ("other", "List agents".to_owned()),
        _ => ("other", str_of(args, "description").unwrap_or(name).to_owned()),
    };
    ToolInfo { kind, title, locations, output: String::new(), diffs }
}

fn mcp_server_name(data: &Value) -> Option<&str> {
    str_of(data, "mcpServerName").or_else(|| str_of(data, "serverName")).filter(|s| !s.is_empty())
}

fn copilot_tool_attribution(name: &str, data: &Value, args: &Value) -> Value {
    if name == "skill" {
        let mut attr = json!({
            "rawName": name,
            "category": "skill",
            "confidence": "observed",
        });
        if let Some(skill) = str_of(args, "skill").filter(|s| !s.is_empty()) {
            attr["skillName"] = json!(skill);
        }
        return attr;
    }
    if let Some(server) = mcp_server_name(data) {
        let tool = str_of(data, "mcpToolName")
            .or_else(|| name.strip_prefix(&format!("{server}-")))
            .or_else(|| name.strip_prefix(&format!("{server}__")))
            .unwrap_or(name);
        return json!({
            "rawName": name,
            "category": "mcp",
            "mcpServer": server,
            "mcpTool": tool,
            "confidence": "observed",
        });
    }
    if let Some((server, tool)) = name.strip_prefix("mcp__").and_then(|r| r.split_once("__")) {
        return json!({
            "rawName": name,
            "category": "mcp",
            "mcpServer": server,
            "mcpTool": tool,
            "confidence": "observed",
        });
    }
    if let Some(tool) = name.strip_prefix("OpenIDEA-").or_else(|| name.strip_prefix("openidea-")) {
        return json!({
            "rawName": name,
            "category": "mcp",
            "mcpServer": "openidea",
            "mcpTool": tool,
            "confidence": "observed",
        });
    }
    let category = match name {
        "bash" | "powershell" | "shell" | "view" | "read_file" | "grep" | "glob" | "semantic_search" | "edit"
        | "create" | "web_fetch" | "web_search" | "sql" | "ask_user" | "read_bash" | "stop_bash" | "list_bash" => {
            "builtin"
        }
        "task" | "read_agent" | "write_agent" | "list_agents" => "subagent",
        _ => "other",
    };
    json!({
        "rawName": name,
        "category": category,
        "confidence": "observed",
    })
}

fn extract_tool_result_text(data: &Value) -> Option<String> {
    if let Some(err) = data.pointer("/error/message").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        return Some(err.to_owned());
    }
    let result = data.get("result")?;
    if let Some(s) = result.as_str() {
        return (!s.is_empty()).then(|| s.to_owned());
    }
    str_of(result, "content")
        .or_else(|| str_of(result, "detailedContent"))
        .or_else(|| str_of(result, "textResultForLlm"))
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// The `agent_id` a background `task` launch reports, from a structured result or its text.
fn extract_subagent_agent(data: &Value) -> Option<String> {
    fn walk(value: &Value) -> Option<String> {
        if let Some(s) = value.as_str() {
            if let Ok(parsed) = serde_json::from_str::<Value>(s.trim()) {
                return walk(&parsed);
            }
            return agent_id_in_text(s);
        }
        if let Some(id) = value
            .get("agent_id")
            .or_else(|| value.get("agentId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            return Some(id.to_owned());
        }
        ["result", "content", "detailedContent", "textResultForLlm", "text", "message"]
            .iter()
            .find_map(|key| value.get(*key).and_then(walk))
    }
    walk(data.get("result")?)
}

/// An `agent_id` named in free text, such as `agent_id: abc123`.
fn agent_id_in_text(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    let (start, key_len) =
        ["agent_id", "agent id", "agentid"].iter().find_map(|key| lower.find(key).map(|index| (index, key.len())))?;
    let rest = text[start + key_len..]
        .trim_start_matches(|c: char| c.is_whitespace() || matches!(c, ':' | '=' | '"' | '\'' | '`'));
    let id: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')).collect();
    (!id.is_empty()).then_some(id)
}

fn tool_content(output: &str, diffs: &[Value]) -> Vec<Value> {
    let mut out = diffs.to_vec();
    if !output.is_empty() {
        out.push(json!({ "type": "content", "content": { "type": "text", "text": output } }));
    }
    out
}

pub(super) fn quota_limits(snapshots: Option<&Value>) -> Option<Value> {
    let map = snapshots?.as_object()?;
    let mut limits = Vec::new();
    for (window, snap) in map {
        let used_pct = snap
            .get("percentageUsed")
            .and_then(Value::as_f64)
            .or_else(|| snap.get("remainingPercentage").and_then(Value::as_f64).map(|rem| 100.0 - rem));
        let Some(used_pct) = used_pct.filter(|p| p.is_finite()) else { continue };
        let resets_ms =
            snap.get("resetsAt").and_then(Value::as_f64).or_else(|| crate::config::reset_date_ms(&snap["resetDate"]));
        let mut entry = json!({
            "window": window,
            "usedPercent": used_pct.clamp(0.0, 100.0),
        });
        if let Some(ms) = resets_ms {
            entry["resetsMs"] = json!(ms);
        }
        limits.push(entry);
    }
    (!limits.is_empty()).then(|| json!({ "sessionUpdate": LIMITS_UPDATE, "limits": limits }))
}

/// Builds an ACP `session/request_permission` payload from Copilot's `permission.requested` data.
pub(super) fn permission_request(session_id: &str, perm: &Value) -> Value {
    let kind = str_of(perm, "kind").unwrap_or("other");
    let tool_call_id = str_of(perm, "toolCallId").unwrap_or("permission");
    let (acp_kind, title, raw_input) = match kind {
        "shell" => {
            let cmd = str_of(perm, "fullCommandText").or_else(|| str_of(perm, "command")).unwrap_or_default();
            let title = str_of(perm, "intention")
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| if cmd.is_empty() { "Run shell command".into() } else { format!("Run {cmd}") });
            ("execute", title, json!({ "command": cmd }))
        }
        "write" => {
            let path = str_of(perm, "fileName").or_else(|| str_of(perm, "path")).unwrap_or("file");
            ("edit", format!("Edit {path}"), json!({ "path": path }))
        }
        "read" => {
            let path = str_of(perm, "path").unwrap_or("file");
            ("read", format!("Read {path}"), json!({ "path": path }))
        }
        "url" => {
            let url = str_of(perm, "url").unwrap_or("URL");
            ("fetch", format!("Allow network access to {url}"), json!({ "url": url }))
        }
        "mcp" => {
            let server = str_of(perm, "serverName").unwrap_or("MCP");
            let tool = str_of(perm, "toolName").unwrap_or("tool");
            ("other", format!("Run {server}: {tool}"), perm.clone())
        }
        _ => {
            let t = str_of(perm, "intention").or_else(|| str_of(perm, "message")).unwrap_or("Allow action");
            ("other", t.to_owned(), perm.clone())
        }
    };
    json!({
        "sessionId": session_id,
        "toolCall": {
            "toolCallId": tool_call_id,
            "kind": acp_kind,
            "title": title,
            "rawInput": raw_input,
        },
        "options": [
            { "optionId": "approve-once", "name": "Allow once", "kind": "allow_once" },
            { "optionId": "approved", "name": "Always allow", "kind": "allow_always" },
            { "optionId": "denied", "name": "Reject", "kind": "reject_once" },
        ],
    })
}

/// Builds an ACP `session/request_permission` question card for Copilot's `userInput.request`.
pub(super) fn user_input_permission_request(session_id: &str, req: &Value) -> Value {
    let question = str_of(req, "question").unwrap_or("Provide input");
    let choices: Vec<Value> = req
        .get("choices")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| c.as_str().map(|label| json!({ "label": label, "description": "" })))
        .collect();
    json!({
        "sessionId": session_id,
        "toolCall": {
            "toolCallId": str_of(req, "toolCallId").unwrap_or("ask_user"),
            "kind": "other",
            "title": question,
            "_meta": {
                "questions": [{
                    "header": "Question",
                    "question": question,
                    "multiSelect": false,
                    "options": choices,
                }]
            }
        },
        "options": [
            { "optionId": "submit", "name": "Submit", "kind": "allow_once" },
            { "optionId": "cancel", "name": "Cancel", "kind": "reject_once" },
        ],
    })
}

/// Converts ACP `mcpServers` array into Copilot's `mcpServers` object map.
pub(super) fn wire_mcp_servers(acp_servers: Option<&Value>) -> Option<Value> {
    let list = acp_servers?.as_array()?;
    let mut out = Map::new();
    for item in list {
        let Some(name) = str_of(item, "name").filter(|n| !n.is_empty()) else { continue };
        let transport = str_of(item, "type").unwrap_or("stdio");
        match transport {
            "http" | "sse" => {
                let Some(url) = str_of(item, "url").filter(|u| !u.is_empty()) else { continue };
                let mut headers = Map::new();
                for kv in item.get("headers").and_then(Value::as_array).into_iter().flatten() {
                    if let (Some(k), Some(v)) = (str_of(kv, "name"), str_of(kv, "value")) {
                        headers.insert(k.to_owned(), json!(v));
                    }
                }
                out.insert(
                    name.to_owned(),
                    json!({
                        "type": transport,
                        "url": url,
                        "headers": headers,
                        "tools": ["*"],
                    }),
                );
            }
            _ => {
                let Some(cmd) = str_of(item, "command").filter(|c| !c.is_empty()) else { continue };
                let args: Vec<Value> = item.get("args").and_then(Value::as_array).cloned().unwrap_or_default();
                let mut env = Map::new();
                for kv in item.get("env").and_then(Value::as_array).into_iter().flatten() {
                    if let (Some(k), Some(v)) = (str_of(kv, "name"), str_of(kv, "value")) {
                        env.insert(k.to_owned(), json!(v));
                    }
                }
                out.insert(
                    name.to_owned(),
                    json!({
                        "type": "local",
                        "command": cmd,
                        "args": args,
                        "env": env,
                        "tools": ["*"],
                    }),
                );
            }
        }
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

/// Extracts `_meta.openidea.mcpServersOff` into Copilot's `disabledMcpServers` string array.
pub(super) fn wire_disabled_mcp_servers(params: &Value) -> Option<Value> {
    let list = params.pointer("/_meta/openidea/mcpServersOff")?.as_array()?;
    let names: Vec<Value> =
        list.iter().filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(|s| json!(s))).collect();
    (!names.is_empty()).then_some(Value::Array(names))
}

/// Converts `commands.list` + `skills.discover` results into ACP `availableCommands`.
pub(super) fn available_commands(commands_res: Option<&Value>, skills_res: Option<&Value>) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for cmd in commands_res.and_then(|v| v.get("commands")).and_then(Value::as_array).into_iter().flatten() {
        let Some(name) = str_of(cmd, "name").map(|n| n.trim_start_matches('/')).filter(|n| !n.is_empty()) else {
            continue;
        };
        if !seen.insert(name.to_owned()) {
            continue;
        }
        let hint = cmd.pointer("/input/hint").and_then(Value::as_str).filter(|h| !h.is_empty());
        let mut seen_choices = HashSet::new();
        let choices: Vec<Value> = cmd
            .pointer("/input/choices")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|ch| {
                let choice_name = str_of(ch, "name").map(str::trim).filter(|n| !n.is_empty())?;
                if !seen_choices.insert(choice_name.to_ascii_lowercase()) {
                    return None;
                }
                Some(json!({
                    "name": choice_name,
                    "description": str_of(ch, "description").unwrap_or_default(),
                }))
            })
            .collect();
        let input = match (hint, choices.is_empty()) {
            (Some(h), false) => Some(json!({ "hint": h, "choices": choices })),
            (Some(h), true) => Some(json!({ "hint": h })),
            (None, false) => Some(json!({ "choices": choices })),
            (None, true) => None,
        };
        out.push(json!({
            "name": name,
            "description": str_of(cmd, "description").unwrap_or_default(),
            "source": "command",
            "input": input,
        }));
    }
    for skill in skills_res.and_then(|v| v.get("skills")).and_then(Value::as_array).into_iter().flatten() {
        if skill.get("enabled").and_then(Value::as_bool) == Some(false)
            || skill.get("userInvocable").and_then(Value::as_bool) == Some(false)
        {
            continue;
        }
        let Some(name) = str_of(skill, "commandName")
            .or_else(|| str_of(skill, "name"))
            .map(|n| n.trim_start_matches('/'))
            .filter(|n| !n.is_empty())
        else {
            continue;
        };
        if !seen.insert(name.to_owned()) {
            continue;
        }
        let hint = str_of(skill, "argumentHint").filter(|h| !h.is_empty());
        out.push(json!({
            "name": name,
            "description": str_of(skill, "description").unwrap_or_default(),
            "source": "skill",
            "input": hint.map(|h| json!({ "hint": h })),
        }));
    }
    if seen.insert("compact".to_owned()) {
        out.push(json!({
            "name": "compact",
            "description": "Compact conversation history to free context window space",
            "source": "command",
            "input": { "hint": "optional focus instructions" },
        }));
    }
    out
}

/// Converts Copilot's `session.metadata.getContextAttribution` payload into [`AgentContextUsage`],
/// grouping items into `System` (`System prompt`, `Tool Definitions`, …) and `User Context`
/// (`Tool Results`, `Messages`, `Skills`, …) without double-counting parent rollup entries.
pub(super) fn context_usage_from_attribution(
    res: &Value,
    fallback_model: &str,
    fallback_limit: Option<u32>,
) -> Option<AgentContextUsage> {
    let attr = res.get("contextAttribution").unwrap_or(res);
    if !attr.is_object() {
        return None;
    }
    let total_tokens = u32_of(attr, "totalTokens")?;
    let max_tokens = u32_of(attr, "limit")
        .filter(|&n| n > 0)
        .or_else(|| u32_of(attr, "promptTokenLimit").filter(|&n| n > 0))
        .or_else(|| fallback_limit.filter(|&n| n > 0))?;
    let reserved_tokens = u32_of(attr, "bufferTokens").filter(|&n| n > 0);
    let model = str_of(attr, "modelId").filter(|s| !s.is_empty()).unwrap_or(fallback_model).to_owned();
    let auto_compact_threshold = u32_of(attr, "compactionThreshold").filter(|&n| n > 0);
    let is_auto_compact_enabled = auto_compact_threshold.map(|_| true);

    let mut categories = Vec::new();
    let entries = attr.get("entries").and_then(Value::as_array).filter(|e| !e.is_empty());

    if let Some(entries) = entries {
        // Any entry referenced via `parentId` is a rollup parent whose children are accounted for individually.
        let parent_ids: HashSet<&str> = entries.iter().filter_map(|e| str_of(e, "parentId")).collect();
        let mut system_rows: Vec<(String, u32)> = Vec::new();
        let mut tool_definitions: u32 = 0;
        let mut tool_results: u32 = 0;
        let mut skills: u32 = 0;
        let mut subagents: u32 = 0;
        let mut mcp_tools: u32 = 0;
        let mut plugins: u32 = 0;
        let mut other_user: BTreeMap<String, u32> = BTreeMap::new();
        let mut accounted: u32 = 0;

        for entry in entries {
            if let Some(id) = str_of(entry, "id")
                && parent_ids.contains(id)
            {
                continue;
            }
            let tokens = u32_of(entry, "tokens").unwrap_or(0);
            if tokens == 0 {
                continue;
            }
            accounted = accounted.saturating_add(tokens);
            match str_of(entry, "kind").unwrap_or_default() {
                "system" => {
                    let label = normalize_system_label(str_of(entry, "label").unwrap_or("System prompt"));
                    if let Some((_, existing)) = system_rows.iter_mut().find(|(k, _)| k == &label) {
                        *existing = existing.saturating_add(tokens);
                    } else {
                        system_rows.push((label, tokens));
                    }
                }
                "toolDefinition" => tool_definitions = tool_definitions.saturating_add(tokens),
                "tool" => tool_results = tool_results.saturating_add(tokens),
                "skill" => skills = skills.saturating_add(tokens),
                "subagent" => subagents = subagents.saturating_add(tokens),
                "mcpServer" => mcp_tools = mcp_tools.saturating_add(tokens),
                "plugin" => plugins = plugins.saturating_add(tokens),
                kind => {
                    let label = str_of(entry, "label").filter(|s| !s.is_empty()).unwrap_or(kind).to_owned();
                    let slot = other_user.entry(label).or_insert(0);
                    *slot = slot.saturating_add(tokens);
                }
            }
        }

        for (name, tokens) in system_rows {
            categories.push(used_category(name, tokens, "System"));
        }
        if tool_definitions > 0 {
            categories.push(used_category("Tool Definitions", tool_definitions, "System"));
        }
        if tool_results > 0 {
            categories.push(used_category("Tool Results", tool_results, "User Context"));
        }
        let messages = total_tokens.saturating_sub(accounted);
        if messages > 0 {
            categories.push(used_category("Messages", messages, "User Context"));
        }
        if skills > 0 {
            categories.push(used_category("Skills", skills, "User Context"));
        }
        if subagents > 0 {
            categories.push(used_category("Sub-agents", subagents, "User Context"));
        }
        if mcp_tools > 0 {
            categories.push(used_category("MCP tools", mcp_tools, "User Context"));
        }
        if plugins > 0 {
            categories.push(used_category("Plugins", plugins, "User Context"));
        }
        for (name, tokens) in other_user {
            categories.push(used_category(name, tokens, "User Context"));
        }
    } else if let Some(cats) = attr.get("categories").and_then(Value::as_object) {
        let get = |k: &str| cats.get(k).and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok()).unwrap_or(0);
        let sys_prompt = get("systemPrompt");
        let custom_inst = get("customInstructions");
        let tool_defs = get("systemTools").saturating_add(get("mcpTools"));
        let messages = get("messages");
        if sys_prompt > 0 {
            categories.push(used_category("System prompt", sys_prompt, "System"));
        }
        if custom_inst > 0 {
            categories.push(used_category("Custom instructions", custom_inst, "System"));
        }
        if tool_defs > 0 {
            categories.push(used_category("Tool Definitions", tool_defs, "System"));
        }
        if messages > 0 {
            categories.push(used_category("Messages", messages, "User Context"));
        }
    }

    push_free_space(&mut categories, total_tokens, max_tokens, reserved_tokens);
    Some(AgentContextUsage {
        categories,
        total_tokens,
        max_tokens,
        model,
        is_auto_compact_enabled,
        auto_compact_threshold,
        reserved_tokens,
    })
}

/// Converts Copilot's `session.metadata.contextInfo` payload into [`AgentContextUsage`].
pub(super) fn context_usage_from_context_info(
    res: &Value,
    fallback_model: &str,
    fallback_limit: Option<u32>,
) -> Option<AgentContextUsage> {
    let info = res.get("contextInfo").unwrap_or(res);
    if !info.is_object() {
        return None;
    }
    let total_tokens = u32_of(info, "totalTokens")?;
    let max_tokens = u32_of(info, "limit")
        .filter(|&n| n > 0)
        .or_else(|| u32_of(info, "promptTokenLimit").filter(|&n| n > 0))
        .or_else(|| fallback_limit.filter(|&n| n > 0))?;
    let reserved_tokens = u32_of(info, "bufferTokens").filter(|&n| n > 0);
    let model = str_of(info, "displayModelName")
        .or_else(|| str_of(info, "modelName"))
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_model)
        .to_owned();
    let auto_compact_threshold = u32_of(info, "compactionThreshold").filter(|&n| n > 0);
    let is_auto_compact_enabled = auto_compact_threshold.map(|_| true);

    let mut categories = Vec::new();
    if let Some(sys) = u32_of(info, "systemTokens").filter(|&n| n > 0) {
        categories.push(used_category("System prompt", sys, "System"));
    }
    if let Some(tools) = u32_of(info, "toolDefinitionsTokens").filter(|&n| n > 0) {
        categories.push(used_category("Tool Definitions", tools, "System"));
    }
    if let Some(conv) = u32_of(info, "conversationTokens").filter(|&n| n > 0) {
        categories.push(used_category("Messages", conv, "User Context"));
    }
    push_free_space(&mut categories, total_tokens, max_tokens, reserved_tokens);
    Some(AgentContextUsage {
        categories,
        total_tokens,
        max_tokens,
        model,
        is_auto_compact_enabled,
        auto_compact_threshold,
        reserved_tokens,
    })
}

/// Fallback breakdown from the latest `session.usage_info` / compaction snapshot.
pub(super) fn context_usage_from_snapshot(snap: &UsageSnapshot, model: &str) -> AgentContextUsage {
    let mut categories = Vec::new();
    if let Some(sys) = snap.system_tokens.filter(|&n| n > 0) {
        categories.push(used_category("System prompt", sys, "System"));
    }
    if let Some(tools) = snap.tool_definitions_tokens.filter(|&n| n > 0) {
        categories.push(used_category("Tool Definitions", tools, "System"));
    }
    if let Some(conv) = snap.conversation_tokens.filter(|&n| n > 0) {
        categories.push(used_category("Messages", conv, "User Context"));
    }
    push_free_space(&mut categories, snap.current_tokens, snap.token_limit, None);
    AgentContextUsage {
        categories,
        total_tokens: snap.current_tokens,
        max_tokens: snap.token_limit,
        model: model.to_owned(),
        is_auto_compact_enabled: None,
        auto_compact_threshold: None,
        reserved_tokens: None,
    }
}

fn used_category(name: impl Into<String>, tokens: u32, group: &str) -> AgentContextCategory {
    AgentContextCategory { name: name.into(), tokens, kind: Some("used".to_owned()), group: Some(group.to_owned()) }
}

fn push_free_space(
    categories: &mut Vec<AgentContextCategory>,
    total_tokens: u32,
    max_tokens: u32,
    reserved_tokens: Option<u32>,
) {
    let free = max_tokens.saturating_sub(total_tokens.saturating_add(reserved_tokens.unwrap_or(0)));
    if free > 0 {
        categories.push(AgentContextCategory {
            name: "Free space".to_owned(),
            tokens: free,
            kind: Some("free".to_owned()),
            group: None,
        });
    }
}

fn normalize_system_label(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "system prompt" | "system" | "system instructions" => "System prompt".to_owned(),
        "custom instructions" => "Custom instructions".to_owned(),
        _ => raw.trim().to_owned(),
    }
}

fn u32_of(v: &Value, key: &str) -> Option<u32> {
    v.get(key).and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok())
}

/// The running entries of a `session.tasks.list` result, in the background-task shape the
/// app shows (`task_id`, `task_type`, `description`).
/// The `state` of a subagent that stopped with an error.
fn subagent_failed(message: Option<&str>) -> Value {
    json!({ "state": "idle", "stopReason": "error", "error": { "message": message } })
}

/// A message between the main session and a subagent: its task, or its answer.
fn subagent_message(id: &str, sender: &str, recipient: &str, text: &str) -> Value {
    json!({
        "sessionUpdate": "session_message",
        "messageId": id,
        "senderSessionId": sender,
        "recipientSessionId": recipient,
        "content": [{ "type": "text", "text": text }],
    })
}

pub(super) fn background_tasks(list: &Value) -> Vec<Value> {
    let tasks = list.get("tasks").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    tasks
        .iter()
        .filter(|t| matches!(str_of(t, "status"), Some("running" | "idle")))
        .filter_map(|t| {
            let id = str_of(t, "id")?;
            let kind = str_of(t, "type").unwrap_or_default();
            let task_type = match kind {
                "shell" => "local_bash",
                "agent" => "local_agent",
                other => other,
            };
            let description =
                str_of(t, "description").filter(|d| !d.is_empty()).or_else(|| str_of(t, "command")).unwrap_or(kind);
            Some(json!({ "task_id": id, "task_type": task_type, "description": description }))
        })
        .collect()
}

const MAX_SESSION_TITLE: usize = 200;
const MAX_GENERATED_TITLE: usize = 80;
const MAX_TITLE_SOURCE_CHARS: usize = 4_000;

/// Whether a `session.title_changed` title is Copilot's own default echo of the raw user
/// prompt (verbatim or truncated at ~500 chars with `...`), rather than a summarized or
/// user-chosen title.
pub(super) fn is_prompt_echo(title: &str, prompt: &str) -> bool {
    let title = normalize_newlines(title.trim());
    let prompt = normalize_newlines(prompt.trim());
    if title.is_empty() || prompt.is_empty() {
        return false;
    }
    if title == prompt {
        return true;
    }
    if let Some(prefix) = title.strip_suffix("...").or_else(|| title.strip_suffix('…')) {
        let prefix = prefix.trim_end();
        if !prefix.is_empty() && prompt.starts_with(prefix) {
            return true;
        }
    }
    false
}

/// Collapses newlines and repeated whitespace in an incoming session title to a single line.
pub(super) fn sanitize_title(raw: &str) -> Option<String> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    (!collapsed.is_empty()).then(|| collapsed.chars().take(MAX_SESSION_TITLE).collect())
}

/// Extracts a concise single-line title from the utility model's reply.
pub(super) fn generated_title(reply: &str) -> Option<String> {
    let line = reply.lines().map(str::trim).find(|l| !l.is_empty())?;
    let line = strip_title_label(line);
    let line = line.trim_matches(|c: char| matches!(c, '"' | '\'' | '`' | '“' | '”' | '「' | '」' | '*'));
    let line = line.trim_end_matches(['.', '。', '!', '?']).trim();
    let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = collapsed.to_ascii_lowercase();
    if collapsed.is_empty() || lower.contains("can't assist with that") || lower.contains("cannot assist with that") {
        return None;
    }
    Some(collapsed.chars().take(MAX_GENERATED_TITLE).collect())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct UtilityModel {
    pub id: String,
    pub reasoning_effort: Option<String>,
}

/// First account utility model returned by `models.list({ includeUtilityModels: true })`,
/// preferring `"none"` or `"low"` reasoning effort when the model supports reasoning so title
/// generation stays fast.
pub(super) fn preferred_utility_model(models_list: &Value) -> Option<UtilityModel> {
    let model = models_list
        .get("models")
        .and_then(Value::as_array)?
        .iter()
        .find(|m| m.get("utility").and_then(Value::as_bool) == Some(true))?;
    let id = str_of(model, "id").map(str::trim).filter(|id| !id.is_empty())?.to_owned();
    let efforts = model
        .get("supportedReasoningEfforts")
        .or_else(|| model.get("supported_reasoning_efforts"))
        .or_else(|| model.pointer("/capabilities/supports/reasoning_effort"))
        .and_then(Value::as_array);
    let reasoning_effort = efforts.and_then(|list| {
        for preferred in ["none", "low"] {
            if list.iter().any(|v| v.as_str() == Some(preferred)) {
                return Some(preferred.to_owned());
            }
        }
        None
    });
    Some(UtilityModel { id, reasoning_effort })
}

/// Builds the bounded input prompt for title generation. Returns `None` until either the
/// user wrote text or the assistant replied (e.g. an image-only prompt waits for turn end).
pub(super) fn title_source(user_text: &str, reply_text: &str, files: &[String]) -> Option<String> {
    let user = user_text.trim();
    let reply = reply_text.trim();
    if user.is_empty() && reply.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    let mut remaining = MAX_TITLE_SOURCE_CHARS;
    if !user.is_empty() {
        let taken = take_chars(user, remaining);
        remaining = remaining.saturating_sub(taken.chars().count());
        parts.push(taken);
    }
    if !files.is_empty() {
        let listed: Vec<&str> = files.iter().map(String::as_str).take(5).collect();
        parts.push(format!("Attached files: {}", listed.join(", ")));
    }
    if !reply.is_empty() && (user.is_empty() || user.chars().count() < 24) && remaining > 0 {
        let taken = take_chars(reply, remaining);
        parts.push(format!("Assistant reply:\n{taken}"));
    }
    Some(format!("Write a title for this request:\n\n<request>\n{}\n</request>", parts.join("\n\n")))
}

fn normalize_newlines(s: &str) -> std::borrow::Cow<'_, str> {
    if s.contains("\r\n") { std::borrow::Cow::Owned(s.replace("\r\n", "\n")) } else { std::borrow::Cow::Borrowed(s) }
}

fn strip_title_label(line: &str) -> &str {
    let bytes = line.as_bytes();
    if bytes.len() >= 6 && bytes[..5].eq_ignore_ascii_case(b"title") && bytes[5] == b':' {
        line[6..].trim()
    } else {
        line
    }
}

fn take_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

fn trim_tail(text: &mut String) {
    if text.len() > MAX_OUTPUT {
        let mut cut = text.len() - MAX_OUTPUT;
        while !text.is_char_boundary(cut) {
            cut += 1;
        }
        text.replace_range(..cut, "");
    }
}

fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}
