//! Claude Code's conversation messages (`assistant`, `user`, `stream_event`, task events)
//! as ACP `session/update`s, for live sessions and for replayed history alike.
//!
//! Subagents (the Agent tool) become ACP subagent sessions whose id is the id of the
//! Agent tool use that launched them: their messages carry it as `parent_tool_use_id`.

use super::tools;
use crate::config::tokens_update;
use crate::{AgentTokens, BACKGROUND_TASKS_UPDATE, LIMITS_UPDATE, OUTPUT_PATH, RETRY_UPDATE};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};

/// One `session/update`: the session it belongs to and the update object.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Update {
    pub session: String,
    pub update: Value,
}

struct ToolUse {
    name: String,
    input: Value,
    /// The session the call belongs to.
    session: String,
    /// The active working directory of `session` when this call started.
    cwd: PathBuf,
    /// A `tool_call` went out for it.
    emitted: bool,
}

#[derive(Default)]
struct Child {
    /// The session that launched it.
    parent: String,
    /// What it said last: its answer when it finishes in the background.
    last_text: String,
    /// Runs in the background (`task_started`): it reports in a task notification, else
    /// in its tool result.
    background: Option<bool>,
    done: bool,
    run: Option<ChildRun>,
    /// Permission requests can overlap. Each decrements the count when answered or cancelled,
    /// even after finish_child closes the run.
    requests: usize,
    /// The model its latest message reported.
    model: Option<String>,
    /// Tokens in its context window as its latest message counted them.
    used: Option<u64>,
    /// The context window last reported for its model.
    window: Option<u64>,
}

struct ChildRun {
    run_id: Option<String>,
    tool_use_id: Option<String>,
}

impl Child {
    fn state_update(&self, session: &str) -> Update {
        let state = if self.requests > 0 { "requires_action" } else { "running" };
        Update {
            session: self.parent.clone(),
            update: json!({ "sessionUpdate": "subagent_update", "sessionId": session, "state": { "state": state } }),
        }
    }
}

/// The compaction reported last, for what still comes about it.
struct Compaction {
    /// Its tool call.
    id: String,
    /// How it ended was sent.
    ended: bool,
    /// Its `compact_boundary` came: the next one is another compaction's.
    bounded: bool,
}

pub(super) struct Translator {
    root: String,
    cwd: PathBuf,
    /// Per-session active working directories when a session entered a worktree (`EnterWorktree`)
    /// or emitted messages with a different absolute `cwd`.
    session_cwds: HashMap<String, PathBuf>,
    /// The client shows subagents as sessions of their own.
    subagents: bool,
    /// Text and thinking blocks that streamed, by API message id: (thought, text).
    streamed: HashMap<String, VecDeque<(bool, String)>>,
    /// The message streaming now, per session.
    streaming: HashMap<String, String>,
    tools: HashMap<String, ToolUse>,
    /// Subagents by the id of their Agent tool use (their session id).
    children: HashMap<String, Child>,
    /// Agent ids (`agent_id`, `task_id`) to the subagent's session id.
    agent_ids: HashMap<String, String>,
    /// `TaskCreate` lists: (task id, content, status).
    tasks: Vec<(String, String, String)>,
    /// Context use of the main conversation: tokens in its last request, the model, the
    /// window of each model seen in a `result`.
    pub used: Option<u64>,
    pub model: Option<String>,
    windows: HashMap<String, u64>,
    /// The window Claude Code itself counts against (`get_context_usage` `maxTokens`) and the
    /// model it was read for. It can be smaller than the model's `contextWindow` in a `result`
    /// (its compaction threshold follows this one), so it wins while the model is the same.
    context_max: Option<(Option<String>, u64)>,
    /// The session's cost so far in USD, as the last `result` reported it.
    cost_usd: Option<f64>,
    /// What the CLI process has used so far, as its last `result` reported it.
    process_tokens: [u64; 3],
    compaction: Option<Compaction>,
    /// The background tasks reported last.
    background: Vec<Value>,
    /// Output files of background commands by task id: the command's tool result names them.
    outputs: HashMap<String, String>,
}

impl Translator {
    pub fn new(root: &str, cwd: PathBuf, subagents: bool) -> Self {
        Self {
            root: root.to_owned(),
            cwd,
            session_cwds: HashMap::new(),
            subagents,
            streamed: HashMap::new(),
            streaming: HashMap::new(),
            tools: HashMap::new(),
            children: HashMap::new(),
            agent_ids: HashMap::new(),
            tasks: Vec::new(),
            used: None,
            model: None,
            windows: HashMap::new(),
            context_max: None,
            cost_usd: None,
            process_tokens: [0; 3],
            compaction: None,
            background: Vec::new(),
            outputs: HashMap::new(),
        }
    }

    fn background_update(&self) -> Update {
        let mut tasks = self.background.clone();
        for task in tasks.iter_mut().filter(|task| task["task_type"] == "local_bash") {
            task[OUTPUT_PATH] = json!(task["task_id"].as_str().and_then(|id| self.outputs.get(id)));
        }
        Update {
            session: self.root.clone(),
            update: json!({ "sessionUpdate": BACKGROUND_TASKS_UPDATE, "tasks": tasks }),
        }
    }

    /// After compaction, restart, or rollback, only the task may still know these links.
    /// Seed closed children so none is announced or stopped until its next run.
    pub fn seed_subagents(&mut self, params: &Value) {
        if !self.subagents {
            return;
        }
        let Some(links) = params.pointer("/_meta/openidea/subagents").and_then(Value::as_array) else { return };
        for link in links {
            let (Some(id), Some(agent)) = (link["sessionId"].as_str(), link["agentId"].as_str()) else { continue };
            let parent = link["parent"].as_str().unwrap_or(&self.root);
            self.children.insert(id.to_owned(), Child { parent: parent.to_owned(), done: true, ..Default::default() });
            self.agent_ids.insert(agent.to_owned(), id.to_owned());
        }
    }

    /// The session a message with `parent_tool_use_id` belongs to; `None` when it is a
    /// subagent's the client doesn't show.
    fn owner(&self, parent: Option<&str>) -> Option<String> {
        match parent {
            None => Some(self.root.clone()),
            Some(p) if self.children.contains_key(p) => Some(p.to_owned()),
            Some(_) => None,
        }
    }

    /// The session of subagent `agent_id` (a permission request's), else the main one.
    pub fn session_of_agent(&self, agent_id: Option<&str>) -> String {
        agent_id.and_then(|a| self.agent_ids.get(a)).cloned().unwrap_or_else(|| self.root.clone())
    }

    /// The subagent session `session`'s agent id, to stop it.
    pub fn agent_of(&self, session: &str) -> Option<String> {
        self.agent_ids.iter().find(|(_, s)| *s == session).map(|(a, _)| a.clone())
    }

    fn active_cwd(&self, session: &str) -> &Path {
        self.session_cwds.get(session).map(PathBuf::as_path).unwrap_or(&self.cwd)
    }

    fn note_message_cwd(&mut self, session: &str, msg: &Value) {
        let Some(raw) = msg.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty()) else { return };
        if !tools::is_abs_path_str(raw) {
            return;
        }
        let path = PathBuf::from(raw);
        if path == self.cwd {
            self.session_cwds.remove(session);
        } else {
            self.session_cwds.insert(session.to_owned(), path);
        }
    }

    /// The call `tool_use_id` as a `toolCall` for a permission request or tool update in `session`.
    pub(super) fn tool_call_in(&self, session: &str, tool_use_id: &str, name: &str, input: &Value) -> Value {
        let mut call = tools::call_fields_in(name, input, &self.cwd, self.active_cwd(session));
        call["toolCallId"] = json!(tool_use_id);
        call
    }

    /// Whether a `tool_call` went out for `id`.
    pub fn emitted(&self, id: &str) -> bool {
        self.tools.get(id).is_some_and(|t| t.emitted)
    }

    /// Ensures the call `id` is shown before something refers to it (a permission request).
    pub fn ensure_call(&mut self, id: &str, name: &str, input: &Value, session: &str) -> Vec<Update> {
        if self.emitted(id) || tools::is_agent(name) && self.subagents {
            return Vec::new();
        }
        let active_cwd = self.active_cwd(session).to_path_buf();
        let mut call = self.tool_call_in(session, id, name, input);
        call["sessionUpdate"] = json!("tool_call");
        call["status"] = json!("pending");
        self.tools.insert(
            id.to_owned(),
            ToolUse {
                name: name.to_owned(),
                input: input.clone(),
                session: session.to_owned(),
                cwd: active_cwd,
                emitted: true,
            },
        );
        vec![Update { session: session.to_owned(), update: call }]
    }

    pub fn on_message(&mut self, msg: &Value) -> Vec<Update> {
        match msg.get("type").and_then(Value::as_str) {
            Some("stream_event") => self.on_stream(msg),
            Some("assistant") => self.on_assistant(msg),
            Some("user") => self.on_user(msg, false),
            Some("system") => self.on_system(msg),
            _ => Vec::new(),
        }
    }

    /// A user message of replayed history: the prompts too.
    pub fn on_history_user(&mut self, msg: &Value) -> Vec<Update> {
        self.on_user(msg, true)
    }

    fn on_stream(&mut self, msg: &Value) -> Vec<Update> {
        let parent = msg.get("parent_tool_use_id").and_then(Value::as_str);
        let Some(session) = self.owner(parent) else { return Vec::new() };
        let Some(event) = msg.get("event") else { return Vec::new() };
        let mut out = Vec::new();
        match event.get("type").and_then(Value::as_str) {
            Some("message_start") => {
                if let Some(id) = event.pointer("/message/id").and_then(Value::as_str) {
                    self.streaming.insert(session.clone(), id.to_owned());
                }
                if let Some(id) = parent {
                    out.extend(self.note_child(id, event.pointer("/message/model"), event.pointer("/message/usage")));
                } else {
                    self.note_usage(event.pointer("/message/usage"), event.pointer("/message/model"));
                }
            }
            Some("message_delta") => {
                if let Some(id) = parent {
                    out.extend(self.note_child(id, None, event.get("usage")));
                } else {
                    self.note_usage(event.get("usage"), None);
                    out.extend(self.usage_update());
                }
            }
            Some("content_block_start") => {
                let block = event.get("content_block").cloned().unwrap_or_default();
                match block.get("type").and_then(Value::as_str) {
                    Some(kind @ ("text" | "thinking")) => {
                        if let Some(id) = self.streaming.get(&session) {
                            self.streamed.entry(id.clone()).or_default().push_back((kind == "thinking", String::new()));
                        }
                    }
                    Some("tool_use") => {
                        // The input streams after this: shown by name until the message has it.
                        let (id, name) = (str_of(&block, "id"), str_of(&block, "name"));
                        if !(id.is_empty() || tools::is_plan(&name) || tools::is_agent(&name) && self.subagents) {
                            out.extend(self.ensure_call(&id, &name, &json!({}), &session));
                        }
                    }
                    _ => {}
                }
            }
            Some("content_block_delta") => {
                let delta = event.get("delta").cloned().unwrap_or_default();
                let (thought, piece) = match delta.get("type").and_then(Value::as_str) {
                    Some("text_delta") => (false, str_of(&delta, "text")),
                    Some("thinking_delta") => (true, str_of(&delta, "thinking")),
                    _ => return out,
                };
                if piece.is_empty() {
                    return out;
                }
                if let Some(id) = self.streaming.get(&session)
                    && let Some(last) = self.streamed.get_mut(id).and_then(|q| q.back_mut())
                    && last.0 == thought
                {
                    last.1.push_str(&piece);
                }
                out.push(chunk(&session, thought, &piece));
            }
            _ => {}
        }
        out
    }

    fn on_assistant(&mut self, msg: &Value) -> Vec<Update> {
        let parent = msg.get("parent_tool_use_id").and_then(Value::as_str);
        let Some(session) = self.owner(parent) else { return Vec::new() };
        self.note_message_cwd(&session, msg);
        let message = msg.get("message").cloned().unwrap_or_default();
        let msg_id = str_of(&message, "id");
        if parent.is_none() && message.get("model").and_then(Value::as_str) != Some("<synthetic>") {
            self.note_usage(message.get("usage"), message.get("model"));
        }
        if parent.is_none() {
            // The conversation went on: the next boundary is not that of one that failed.
            self.compaction = self.compaction.take().filter(|c| !c.ended || c.bounded);
        }
        let mut out = Vec::new();
        for block in message.get("content").and_then(Value::as_array).into_iter().flatten() {
            match block.get("type").and_then(Value::as_str) {
                Some(kind @ ("text" | "thinking")) => {
                    let thought = kind == "thinking";
                    let full = str_of(block, if thought { "thinking" } else { "text" });
                    if !thought && let Some(child) = self.children.get_mut(&session) {
                        child.last_text = full.clone();
                    }
                    // What streamed already is not sent again.
                    let streamed = self.streamed.get_mut(&msg_id).and_then(|q| {
                        let i = q.iter().position(|(t, _)| *t == thought)?;
                        q.remove(i)
                    });
                    let rest = match &streamed {
                        Some((_, s)) => full.strip_prefix(s.as_str()).unwrap_or_default(),
                        None => full.as_str(),
                    };
                    if !rest.is_empty() {
                        out.push(chunk(&session, thought, rest));
                    }
                }
                Some("tool_use" | "server_tool_use" | "mcp_tool_use") => out.extend(self.on_tool_use(block, &session)),
                _ => {}
            }
        }
        if let Some(id) = parent {
            out.extend(self.note_child(id, message.get("model"), message.get("usage")));
        } else {
            out.extend(self.usage_update());
        }
        out
    }

    fn on_tool_use(&mut self, block: &Value, session: &str) -> Vec<Update> {
        let (id, name) = (str_of(block, "id"), str_of(block, "name"));
        let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
        let active_cwd = self.active_cwd(session).to_path_buf();
        if name == "TodoWrite" {
            self.tools.insert(
                id,
                ToolUse { name, input: input.clone(), session: session.to_owned(), cwd: active_cwd, emitted: false },
            );
            return tools::todo_entries(&input)
                .map(|entries| vec![Update { session: session.to_owned(), update: plan(entries) }])
                .unwrap_or_default();
        }
        if tools::is_agent(&name) && self.subagents {
            let fresh = !self.children.contains_key(&id);
            self.tools.insert(
                id.clone(),
                ToolUse { name, input: input.clone(), session: session.to_owned(), cwd: active_cwd, emitted: false },
            );
            if !fresh {
                return Vec::new();
            }
            if let Some(parent_cwd) = self.session_cwds.get(session).cloned() {
                self.session_cwds.insert(id.clone(), parent_cwd);
            }
            self.children.insert(id.clone(), Child { parent: session.to_owned(), ..Child::default() });
            let s = |k: &str| input.get(k).and_then(Value::as_str);
            let mut announce = json!({
                "sessionUpdate": "subagent_update", "sessionId": id,
                "title": s("subagent_type").unwrap_or("Agent"),
                "capabilities": { "cancel": {} }, "state": { "state": "running" },
            });
            if let Some(d) = s("description") {
                announce["description"] = json!(d);
            }
            let mut out = vec![Update { session: session.to_owned(), update: announce }];
            if let Some(prompt) = s("prompt") {
                let message = json!({
                    "sessionUpdate": "session_message", "messageId": id,
                    "senderSessionId": session, "recipientSessionId": id,
                    "content": [{ "type": "text", "text": prompt }],
                });
                out.push(Update { session: session.to_owned(), update: message.clone() });
                out.push(Update { session: id, update: message });
            }
            return out;
        }
        if tools::is_plan(&name) {
            self.tools
                .insert(id, ToolUse { name, input, session: session.to_owned(), cwd: active_cwd, emitted: false });
            return Vec::new();
        }
        let was_emitted = self.emitted(&id);
        let mut fields = self.tool_call_in(session, &id, &name, &input);
        self.tools.insert(id, ToolUse { name, input, session: session.to_owned(), cwd: active_cwd, emitted: true });
        fields["sessionUpdate"] = json!(if was_emitted { "tool_call_update" } else { "tool_call" });
        if !was_emitted {
            fields["status"] = json!("pending");
        }
        vec![Update { session: session.to_owned(), update: fields }]
    }

    fn on_user(&mut self, msg: &Value, history: bool) -> Vec<Update> {
        let parent = msg.get("parent_tool_use_id").and_then(Value::as_str);
        let Some(session) = self.owner(parent) else { return Vec::new() };
        self.note_message_cwd(&session, msg);
        let structured = msg.get("tool_use_result").or_else(|| msg.get("toolUseResult"));
        let content = msg.pointer("/message/content");
        let mut out = Vec::new();
        if let Some(text) = content.and_then(Value::as_str) {
            if history && parent.is_none() {
                out.push(Update {
                    session,
                    update: json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": text } }),
                });
            }
            return out;
        }
        let blocks = content.and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        if let Some((id, path)) = structured
            .and_then(|s| s["backgroundTaskId"].as_str().zip(s["backgroundOutputPath"].as_str()))
            .filter(|(_, path)| tools::is_abs_path_str(path))
        {
            self.outputs.insert(id.to_owned(), path.to_owned());
            if self.background.iter().any(|task| task["task_id"] == id) {
                out.push(self.background_update());
            }
        }
        let results = blocks.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_result")).count();
        for block in blocks {
            match block.get("type").and_then(Value::as_str) {
                Some("tool_result") => {
                    // `tool_use_result` describes the message's only result.
                    let structured = structured.filter(|_| results == 1);
                    out.extend(self.on_tool_result(block, structured));
                }
                Some("text") if history && parent.is_none() => out.push(Update {
                    session: session.clone(),
                    update: json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": str_of(block, "text") } }),
                }),
                Some("image") if history && parent.is_none() => {
                    let source = block.get("source").cloned().unwrap_or_default();
                    out.push(Update {
                        session: session.clone(),
                        update: json!({ "sessionUpdate": "user_message_chunk", "content": {
                            "type": "image", "data": str_of(&source, "data"), "mimeType": str_of(&source, "media_type") } }),
                    });
                }
                _ => {}
            }
        }
        out
    }

    fn on_tool_result(&mut self, block: &Value, structured: Option<&Value>) -> Vec<Update> {
        let id = str_of(block, "tool_use_id");
        let Some(tool) = self.tools.get(&id) else { return Vec::new() };
        let (name, input, session, tool_cwd, emitted) =
            (tool.name.clone(), tool.input.clone(), tool.session.clone(), tool.cwd.clone(), tool.emitted);
        let failed = block.get("is_error").and_then(Value::as_bool) == Some(true);
        if tools::is_agent(&name) && self.children.contains_key(&id) {
            let mut out = Vec::new();
            // Transcripts omit task_started, so replay needs the agent id from the Agent result.
            if let Some(agent) = structured
                .filter(|s| matches!(s["status"].as_str(), Some("completed" | "async_launched")))
                .and_then(|s| s["agentId"].as_str())
                && !self.agent_ids.contains_key(agent)
            {
                self.agent_ids.insert(agent.to_owned(), id.clone());
                out.push(Update {
                    session,
                    update: json!({"sessionUpdate": "subagent_update", "sessionId": id,
                        "_meta": {"openidea": {"agentId": agent}}}),
                });
            }
            // A background launch reports its result later, in a task notification.
            let launched = structured.and_then(|s| s.get("status")).and_then(Value::as_str) == Some("async_launched")
                || structured.and_then(|s| s.get("isAsync")).and_then(Value::as_bool) == Some(true);
            if launched && !failed {
                return out;
            }
            // Its report, without what the harness adds for the model.
            let report = structured
                .filter(|s| s.get("status").and_then(Value::as_str) == Some("completed"))
                .and_then(|s| s.get("content")?.as_array().cloned())
                .map(|blocks| {
                    blocks
                        .iter()
                        .filter_map(|b| b.get("text").and_then(Value::as_str))
                        .filter(|t| !t.trim_start().starts_with("<tools-used"))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_else(|| tools::result_text(block));
            let state = if failed { "error" } else { "end_turn" };
            out.extend(self.finish_child(&id, state, Some(report)));
            return out;
        }
        if tools::is_plan(&name) {
            if !failed && let Some(entries) = self.task_plan(&name, &input, block, structured) {
                return vec![Update { session, update: plan(entries) }];
            }
            return Vec::new();
        }
        if !emitted {
            return Vec::new();
        }
        let mut update = tools::result_fields_in(&name, &input, block, structured, &self.cwd, &tool_cwd);
        if !failed && name == "EnterWorktree" {
            let wt_path = structured
                .and_then(|s| {
                    s.get("worktreePath")
                        .or_else(|| s.get("worktree_path"))
                        .or_else(|| s.get("path"))
                        .and_then(Value::as_str)
                })
                .filter(|p| !p.is_empty());
            if let Some(wt_path) = wt_path
                && tools::is_abs_path_str(wt_path)
            {
                self.session_cwds.insert(session.clone(), PathBuf::from(wt_path));
                update["locations"] = json!([{ "path": wt_path }]);
            }
        } else if !failed && name == "ExitWorktree" {
            self.session_cwds.remove(&session);
        }
        update["sessionUpdate"] = json!("tool_call_update");
        update["toolCallId"] = json!(id);
        vec![Update { session, update }]
    }

    /// Ends subagent `id` (`stop` an ACP stop reason, or `error`) with its answer.
    fn finish_child(&mut self, id: &str, stop: &str, reply: Option<String>) -> Vec<Update> {
        let Some(child) = self.children.get_mut(id) else { return Vec::new() };
        if child.done {
            return Vec::new();
        }
        child.done = true;
        let parent = child.parent.clone();
        let reply = reply.filter(|r| !r.trim().is_empty()).unwrap_or_else(|| child.last_text.clone());
        let mut state = json!({ "state": "idle", "stopReason": stop });
        if stop == "error" {
            state["error"] = json!({ "code": -32603, "message": if reply.is_empty() { "The subagent failed." } else { reply.as_str() } });
        }
        let mut out = vec![Update {
            session: parent.clone(),
            update: json!({ "sessionUpdate": "subagent_update", "sessionId": id, "state": state }),
        }];
        if !reply.is_empty() && stop != "error" {
            out.push(Update {
                session: parent.clone(),
                update: json!({
                    "sessionUpdate": "session_message", "messageId": format!("{id}:reply"),
                    "senderSessionId": id, "recipientSessionId": parent,
                    "content": [{ "type": "text", "text": reply }],
                }),
            });
        }
        out
    }

    /// A run resumed by SendMessage carries that call's tool_use_id and keeps the child's task_id.
    fn task_child(&self, tool_use: &str, task: Option<&str>) -> Option<String> {
        self.children.get_key_value(tool_use).map(|(id, _)| id).or_else(|| self.agent_ids.get(task?)).cloned()
    }

    fn on_system(&mut self, msg: &Value) -> Vec<Update> {
        let tool_use = str_of(msg, "tool_use_id");
        let task = msg["task_id"].as_str();
        let run_id = msg["run_id"].as_str();
        match msg.get("subtype").and_then(Value::as_str) {
            Some("task_started") => {
                if let Some(id) = self.task_child(&tool_use, task)
                    && let Some(child) = self.children.get_mut(&id)
                {
                    if run_id.is_some() && run_id == child.run.as_ref().and_then(|r| r.run_id.as_deref()) {
                        return Vec::new();
                    }
                    let resumed = child.done || child.run.is_some();
                    child.run = Some(ChildRun {
                        run_id: run_id.map(str::to_owned),
                        tool_use_id: msg["tool_use_id"].as_str().map(str::to_owned),
                    });
                    let mut update = if resumed {
                        child.done = false;
                        child.last_text.clear();
                        // The Agent result has already arrived, so only a notification can finish this run.
                        child.background = Some(true);
                        Some(child.state_update(&id))
                    } else {
                        child.background = msg["is_backgrounded"].as_bool();
                        None
                    };
                    if let Some(task) = task {
                        let linked = update.get_or_insert_with(|| Update {
                            session: child.parent.clone(),
                            update: json!({"sessionUpdate": "subagent_update", "sessionId": id}),
                        });
                        linked.update["_meta"] = json!({"openidea": {"agentId": task}});
                        self.agent_ids.insert(task.to_owned(), id);
                    }
                    return update.into_iter().collect();
                } else if let Some(t) = self.tools.get(&tool_use).filter(|t| t.emitted) {
                    let update =
                        json!({ "sessionUpdate": "tool_call_update", "toolCallId": tool_use, "status": "in_progress" });
                    return vec![Update { session: t.session.clone(), update }];
                }
                Vec::new()
            }
            // Claude Code retries a failed API request on its own; without this the turn looks stuck.
            Some("api_retry") => {
                let n = |k: &str| msg.get(k).and_then(Value::as_u64);
                let error = msg.get("error").and_then(|e| {
                    e.as_str().map(str::to_owned).or_else(|| e.get("message")?.as_str().map(str::to_owned))
                });
                vec![Update {
                    session: self.root.clone(),
                    update: json!({
                        "sessionUpdate": RETRY_UPDATE,
                        "attempt": n("attempt").unwrap_or(1),
                        "maxRetries": n("max_retries"),
                        "retryDelayMs": n("retry_delay_ms").unwrap_or(0),
                        "error": error,
                    }),
                }]
            }
            Some("task_notification") => {
                let Some(id) = self.task_child(&tool_use, task) else { return Vec::new() };
                let child = &self.children[&id];
                let status = msg["status"].as_str();
                // Self-resumes reuse the tool_use_id, which still distinguishes SendMessage runs without run_id.
                // A stopped report with neither id can belong to the previous process.
                let current_tool = child.run.as_ref().map_or(Some(id.as_str()), |r| r.tool_use_id.as_deref());
                let current = if let Some((current, reported)) =
                    child.run.as_ref().and_then(|r| r.run_id.as_deref()).zip(run_id)
                {
                    current == reported
                } else if let Some((current, reported)) = current_tool.zip(msg["tool_use_id"].as_str()) {
                    current == reported
                } else {
                    status != Some("stopped")
                };
                if !current || child.background == Some(false) {
                    return Vec::new();
                }
                let stop = match status {
                    Some("failed") => "error",
                    Some("killed" | "stopped" | "cancelled") => "cancelled",
                    _ => "end_turn",
                };
                let summary = msg.get("summary").and_then(Value::as_str).map(str::to_owned);
                let last = (!child.last_text.is_empty()).then(|| child.last_text.clone());
                self.finish_child(&id, stop, last.or(summary))
            }
            // Compaction replaced the conversation with its summary: the context now holds
            // `post_tokens`. Without it the stale count must not come back with the result;
            // the driver asks Claude Code instead (`Session::refresh_usage`).
            Some("compact_boundary") => {
                self.used = msg.pointer("/compact_metadata/post_tokens").and_then(Value::as_u64);
                let mut out: Vec<Update> = self.usage_update().into_iter().collect();
                out.push(self.on_compacted(msg));
                out
            }
            // A turn's background tasks (`run_in_background`) outlive it: the task keeps
            // the list and stays up while it isn't empty (see `Task::release_when_idle`).
            Some("background_tasks_changed") => {
                let Some(tasks) = msg.get("tasks").and_then(Value::as_array).cloned() else { return Vec::new() };
                self.background = tasks;
                vec![self.background_update()]
            }
            _ => Vec::new(),
        }
    }

    /// A `status` message as far as it tells of a compaction: `compacting` when one starts (and
    /// again while it runs), then how it ended. `cancelled`: the user stopped the turn.
    pub fn on_compact_status(&mut self, msg: &Value, cancelled: bool) -> Option<Update> {
        let s = |k: &str| msg.get(k).and_then(Value::as_str);
        let open = self.compaction.as_ref().is_some_and(|c| !c.ended);
        match (s("status"), s("compact_result")) {
            (Some("compacting"), _) if !open => {
                let id = format!("compaction:{}", uuid::Uuid::new_v4());
                self.compaction = Some(Compaction { id: id.clone(), ended: false, bounded: false });
                Some(self.compaction_call(&id, true, "in_progress", json!({})))
            }
            (_, Some("success")) if open => self.end_compaction("completed", json!({})),
            (_, Some("failed")) => {
                // Refused before it started, or how the last one ended is known already.
                if !open && self.compaction.is_some() {
                    return None;
                }
                let error = s("compact_error").filter(|e| !e.trim().is_empty());
                let stopped = cancelled || error == Some("aborted");
                let meta = json!({ "stopped": stopped });
                let mut update = match open {
                    true => self.end_compaction("failed", meta)?,
                    false => {
                        let id = format!("compaction:{}", uuid::Uuid::new_v4());
                        self.compaction = Some(Compaction { id: id.clone(), ended: true, bounded: false });
                        self.compaction_call(&id, true, "failed", meta)
                    }
                };
                if let Some(error) = error.filter(|_| !stopped) {
                    update.update["content"] =
                        json!([{ "type": "content", "content": { "type": "text", "text": error } }]);
                }
                Some(update)
            }
            // Given up without a result. A mode change has no status either.
            (None, None) if open && s("permissionMode").is_none() => self.stop_compaction(),
            _ => None,
        }
    }

    /// The conversation was compacted (`compact_boundary`): completes the call of the compaction
    /// that was running, or shows one nothing was heard of before.
    fn on_compacted(&mut self, msg: &Value) -> Update {
        let n = |k: &str| msg.pointer(&format!("/compact_metadata/{k}")).and_then(Value::as_u64);
        let meta =
            json!({ "preTokens": n("pre_tokens"), "postTokens": n("post_tokens"), "durationMs": n("duration_ms") });
        let known = self.compaction.take().filter(|c| !c.bounded);
        let first = known.is_none();
        let id = known.map(|c| c.id).unwrap_or_else(|| {
            let uuid = msg.get("uuid").and_then(Value::as_str).map(str::to_owned);
            format!("compaction:{}", uuid.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()))
        });
        self.compaction = Some(Compaction { id: id.clone(), ended: true, bounded: true });
        self.compaction_call(&id, first, "completed", meta)
    }

    /// What the context holds after the last compaction, which didn't report it itself.
    pub fn on_compacted_usage(&self, used: u64) -> Option<Update> {
        let c = self.compaction.as_ref().filter(|c| c.bounded)?;
        let update = json!({ "sessionUpdate": "tool_call_update", "toolCallId": c.id,
            "_meta": { "openidea": { "compaction": { "postTokens": used } } } });
        Some(Update { session: self.root.clone(), update })
    }

    /// Ends a compaction still running when its turn or its process is over.
    pub fn stop_compaction(&mut self) -> Option<Update> {
        self.end_compaction("failed", json!({ "stopped": true }))
    }

    /// A new turn starts: what comes about a compaction is not about an earlier turn's.
    pub fn new_turn(&mut self) {
        self.compaction = None;
    }

    /// A CLI process starts: it counts its tokens on from `saved` ([`super::history::saved_tokens`]).
    pub fn new_process(&mut self, saved: [u64; 3]) {
        self.process_tokens = saved;
    }

    fn end_compaction(&mut self, status: &str, meta: Value) -> Option<Update> {
        let c = self.compaction.as_mut().filter(|c| !c.ended)?;
        c.ended = true;
        let id = c.id.clone();
        Some(self.compaction_call(&id, false, status, meta))
    }

    fn compaction_call(&self, id: &str, first: bool, status: &str, meta: Value) -> Update {
        let mut update = json!({ "sessionUpdate": "tool_call_update", "toolCallId": id, "status": status,
            "_meta": { "openidea": { "compaction": meta } } });
        if first {
            update["sessionUpdate"] = json!("tool_call");
            update["title"] = json!("Compact conversation");
            update["kind"] = json!("other");
        }
        Update { session: self.root.clone(), update }
    }

    /// Marks subagent `session` waiting for (or no longer waiting for) the user.
    pub fn child_state(&mut self, session: &str, waiting: bool) -> Option<Update> {
        let child = self.children.get_mut(session)?;
        if waiting {
            child.requests += 1;
        } else {
            child.requests = child.requests.saturating_sub(1);
        }
        (!child.done).then(|| child.state_update(session))
    }

    /// Subagents still working when their agent is gone.
    pub fn stop_children(&mut self) -> Vec<Update> {
        let ids: Vec<String> = self.children.iter().filter(|(_, c)| !c.done).map(|(id, _)| id.clone()).collect();
        ids.iter().flat_map(|id| self.finish_child(id, "cancelled", None)).collect()
    }

    fn task_plan(
        &mut self,
        name: &str,
        input: &Value,
        block: &Value,
        structured: Option<&Value>,
    ) -> Option<Vec<Value>> {
        let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
        match name {
            "TaskCreate" => {
                let id =
                    structured.and_then(|r| r.pointer("/task/id")).and_then(Value::as_str).map(str::to_owned).or_else(
                        || {
                            let text = tools::result_text(block);
                            let rest = text.trim().strip_prefix("Task #")?;
                            Some(rest.split_whitespace().next()?.to_owned())
                        },
                    )?;
                self.tasks.push((id, s(input, "subject").unwrap_or_default(), "pending".into()));
            }
            "TaskUpdate" => {
                let id = s(input, "taskId")?;
                if s(input, "status").as_deref() == Some("deleted") {
                    self.tasks.retain(|t| t.0 != id);
                } else {
                    let t = self.tasks.iter_mut().find(|t| t.0 == id)?;
                    if let Some(st) = s(input, "status") {
                        t.2 = st;
                    }
                    if let Some(sub) = s(input, "subject") {
                        t.1 = sub;
                    }
                }
            }
            "TaskList" => {
                let list = structured?.get("tasks")?.as_array()?;
                self.tasks = list
                    .iter()
                    .filter_map(|t| {
                        Some((s(t, "id")?, s(t, "subject")?, s(t, "status").unwrap_or_else(|| "pending".into())))
                    })
                    .collect();
            }
            _ => return None,
        }
        Some(self.tasks.iter().map(|(_, c, st)| json!({ "content": c, "status": st, "priority": "medium" })).collect())
    }

    fn note_usage(&mut self, usage: Option<&Value>, model: Option<&Value>) {
        if let Some(m) = model.and_then(Value::as_str).filter(|m| *m != "<synthetic>") {
            self.model = Some(m.to_owned());
        }
        if let Some(total) = usage.and_then(usage_total) {
            self.used = Some(total);
        }
    }

    /// Reports subagent `id`'s model and context use, as a message or usage update gives them.
    fn note_child(&mut self, id: &str, model: Option<&Value>, usage: Option<&Value>) -> Option<Update> {
        let model = model.and_then(Value::as_str).filter(|m| *m != "<synthetic>");
        let used = usage.and_then(usage_total);
        let windows = &self.windows;
        let child = self.children.get_mut(id)?;
        let mut changed = false;
        if let Some(model) = model
            && child.model.as_deref() != Some(model)
        {
            child.model = Some(model.to_owned());
            changed = true;
        }
        if let Some(used) = used
            && child.used != Some(used)
        {
            child.used = Some(used);
            changed = true;
        }
        let window = child.model.as_deref().and_then(|m| model_window(windows, m));
        if window != child.window {
            child.window = window;
            changed = true;
        }
        changed.then(|| child_update(id, child)).flatten()
    }

    /// Reports the model windows a `result` just taught to the cards of subagents that reported usage.
    fn child_window_updates(&mut self) -> Vec<Update> {
        let windows = &self.windows;
        self.children
            .iter_mut()
            .filter_map(|(id, child)| {
                let model = child.model.as_deref()?;
                let window = model_window(windows, model);
                if window == child.window {
                    return None;
                }
                child.window = window;
                child.used.is_some().then(|| child_update(id, child)).flatten()
            })
            .collect()
    }

    /// Learns the context window of the models a `result` reports; returns the usage then.
    pub fn on_result(&mut self, result: &Value) -> Vec<Update> {
        for (model, u) in result.get("modelUsage").and_then(Value::as_object).into_iter().flatten() {
            if let Some(w) = u.get("contextWindow").and_then(Value::as_u64).filter(|w| *w > 0) {
                self.windows.insert(model.clone(), w);
            }
        }
        if let Some(cost) = result.get("total_cost_usd").and_then(Value::as_f64).filter(|c| c.is_finite()) {
            self.cost_usd = Some(cost);
        }
        let tokens = self.tokens_update(result);
        let mut out: Vec<Update> = self.stop_compaction().into_iter().chain(self.usage_update()).collect();
        out.extend(self.child_window_updates());
        out.extend(tokens);
        out
    }

    /// What the session used since the last `result`, as a [`crate::TOKENS_UPDATE`]. `modelUsage`
    /// counts the whole process, subagents included (`usage` leaves them out).
    fn tokens_update(&mut self, result: &Value) -> Option<Update> {
        let models = result.get("modelUsage")?.as_object()?;
        // Empty for a turn stopped before it began.
        let used = if models.is_empty() {
            AgentTokens::default()
        } else {
            let total = model_tokens(models);
            if total == [0; 3] {
                return None;
            }
            let used = AgentTokens::since(total, self.process_tokens).unwrap_or_else(|| AgentTokens::of(total));
            self.process_tokens = total;
            used
        };
        Some(Update { session: self.root.clone(), update: tokens_update(&used) })
    }

    /// The context usage Claude Code reports (`get_context_usage`), as a usage update.
    pub fn on_context_usage(&mut self, used: u64, size: u64) -> Update {
        self.used = Some(used);
        self.context_max = Some((self.model.clone(), size));
        let mut update = json!({ "sessionUpdate": "usage_update", "used": used, "size": size });
        if let Some(amount) = self.cost_usd {
            update["cost"] = json!({ "amount": amount, "currency": "USD" });
        }
        Update { session: self.root.clone(), update }
    }

    fn usage_update(&self) -> Option<Update> {
        let used = self.used?;
        let own = self.context_max.as_ref().filter(|(model, _)| *model == self.model).map(|(_, size)| size);
        let size = own
            .copied()
            .or_else(|| self.model.as_deref().and_then(|m| model_window(&self.windows, m)))
            .or_else(|| (self.windows.len() == 1).then(|| self.windows.values().next().copied()).flatten())?;
        let mut update = json!({ "sessionUpdate": "usage_update", "used": used, "size": size });
        if let Some(amount) = self.cost_usd {
            update["cost"] = json!({ "amount": amount, "currency": "USD" });
        }
        Some(Update { session: self.root.clone(), update })
    }

    /// The usage-limit windows a `rate_limit_event` reports, as a [`LIMITS_UPDATE`]: every
    /// window of `unifiedWindows`, or the single `rateLimitType` window older versions send.
    pub fn on_rate_limit(&self, info: &Value) -> Option<Update> {
        let window = |name: &str, w: &Value| {
            let utilization = w.get("utilization")?.as_f64()?;
            Some(json!({
                "window": name,
                "usedPercent": utilization * 100.0,
                "resetsMs": w.get("resetsAt").and_then(Value::as_f64).map(|s| s * 1000.0),
            }))
        };
        let limits: Vec<Value> = match info.get("unifiedWindows").and_then(Value::as_object) {
            Some(windows) => windows.iter().filter_map(|(name, w)| window(name, w)).collect(),
            None => {
                info.get("rateLimitType").and_then(Value::as_str).and_then(|t| window(t, info)).into_iter().collect()
            }
        };
        (!limits.is_empty()).then(|| Update {
            session: self.root.clone(),
            update: json!({ "sessionUpdate": LIMITS_UPDATE, "limits": limits, "partial": true }),
        })
    }
}

// get_usage already returns percentages. Stream events above use fractions.
pub(super) fn usage_limits(response: &Value) -> Value {
    let mut limits = Vec::new();
    for name in ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"] {
        let w = &response["rate_limits"][name];
        if let Some(used) = w["utilization"].as_f64() {
            limits.push(
                json!({"window":name, "usedPercent":used, "resetsMs":crate::config::reset_date_ms(&w["resets_at"])}),
            );
        }
    }
    json!({"limits":limits, "partial":true})
}

/// The `[input, cached, output]` tokens a `modelUsage` counts, all models together.
pub(super) fn model_tokens(models: &serde_json::Map<String, Value>) -> [u64; 3] {
    let sum = |keys: &[&str]| {
        let counts = models.values().flat_map(|u| keys.iter().filter_map(|k| u.get(*k)?.as_u64()));
        counts.fold(0, u64::saturating_add)
    };
    [
        sum(&["inputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"]),
        sum(&["cacheReadInputTokens"]),
        sum(&["outputTokens"]),
    ]
}

/// Tokens in the context a message's `usage` counted, when it counted any.
fn usage_total(usage: &Value) -> Option<u64> {
    let n = |k: &str| usage.get(k).and_then(Value::as_u64).unwrap_or(0);
    let total =
        n("input_tokens") + n("output_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens");
    (total > 0).then_some(total)
}

/// The context window reported for `model`, by its id or a longer id it names.
fn model_window(windows: &HashMap<String, u64>, model: &str) -> Option<u64> {
    windows.get(model).copied().or_else(|| windows.iter().find(|(k, _)| k.starts_with(model)).map(|(_, v)| *v))
}

/// A subagent card update with what `child` reported of its model and context use.
fn child_update(id: &str, child: &Child) -> Option<Update> {
    let mut update = json!({ "sessionUpdate": "subagent_update", "sessionId": id });
    let mut reported = false;
    if let Some(model) = &child.model {
        update["model"] = json!(model);
        reported = true;
    }
    if let Some(used) = child.used {
        let mut context = json!({ "used": u32::try_from(used).unwrap_or(u32::MAX) });
        if let Some(size) = child.window {
            context["size"] = json!(u32::try_from(size).unwrap_or(u32::MAX));
        }
        update["context"] = context;
        reported = true;
    }
    reported.then(|| Update { session: child.parent.clone(), update })
}

fn chunk(session: &str, thought: bool, text: &str) -> Update {
    let kind = if thought { "agent_thought_chunk" } else { "agent_message_chunk" };
    Update {
        session: session.to_owned(),
        update: json!({ "sessionUpdate": kind, "content": { "type": "text", "text": text } }),
    }
}

fn plan(entries: Vec<Value>) -> Value {
    json!({ "sessionUpdate": "plan", "entries": entries })
}

fn str_of(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}
