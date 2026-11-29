//! Shared cross-agent memory tools (`agent_memory_*`) exposed by OpenIDEA's built-in
//! `openidea` MCP server when `agents.memory.crossAgentSync` is enabled (#6810).

use crate::mcp::tool::{Call, Output, Param, ParamType, Tool};
use ide_agent::McpScope;
use ide_agent::memory::{SharedMcpWrite, shared_mcp_delete, shared_mcp_list, shared_mcp_read, shared_mcp_write};
use ide_core::{IdeError, IdeEvent, IdeResult};
use serde_json::json;

pub fn tools() -> Vec<Tool> {
    vec![agent_memory_list(), agent_memory_read(), agent_memory_write(), agent_memory_delete()]
}

fn parse_scope(raw: Option<&str>, default: Option<McpScope>) -> IdeResult<Option<McpScope>> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(default),
        Some(s) if s.eq_ignore_ascii_case("workspace") || s.eq_ignore_ascii_case("project") => {
            Ok(Some(McpScope::Workspace))
        }
        Some(s) if s.eq_ignore_ascii_case("user") || s.eq_ignore_ascii_case("global") => Ok(Some(McpScope::User)),
        Some(other) => Err(IdeError::invalid(format!("invalid `scope` `{other}`: expected `workspace` or `user`"))),
    }
}

fn emit_memory_changed(call: &Call) {
    let event = IdeEvent::SettingsChanged { key: "agents.memory".into() };
    for p in call.host.projects() {
        p.sink.emit(event.clone());
    }
}

fn agent_memory_list() -> Tool {
    Tool::new(
        "agent_memory_list",
        "Lists portable OpenIDEA shared memories (`~/.agents/memory` and `.openidea/memory`) available across coding agents (`claude`, `codex`, `copilot`, `cursor`, `gemini`, `opencode`, and ACP).",
        |call| async move {
            let scope = parse_scope(call.opt_str("scope")?.as_deref(), None)?;
            let ws = call.root().to_path_buf();
            let home = call.host.home_dir();
            let trusted = call.project.is_trusted();
            let items = call.host.blocking(move || Ok(shared_mcp_list(Some(&ws), home.as_deref(), trusted, scope))).await?;
            Output::json(json!({ "memories": items }))
        },
    )
    .param(Param::optional(
        "scope",
        ParamType::String,
        "Optional scope filter: `workspace` (`.openidea/memory` + `.agents/memory`) or `user` (`~/.agents/memory`). Omit for both.",
    ))
}

fn agent_memory_read() -> Tool {
    Tool::new(
        "agent_memory_read",
        "Reads the Markdown contents of one portable OpenIDEA shared memory by `name`.",
        |call| async move {
            let name = call.str("name")?;
            let scope = parse_scope(call.opt_str("scope")?.as_deref(), None)?;
            let ws = call.root().to_path_buf();
            let home = call.host.home_dir();
            let trusted = call.project.is_trusted();
            let name_for_read = name.clone();
            let (found_scope, path, content) = call
                .host
                .blocking(move || {
                    shared_mcp_read(&name_for_read, scope, Some(&ws), home.as_deref(), trusted)
                        .map_err(IdeError::not_found)
                })
                .await?;
            Output::json(json!({
                "name": name.trim_end_matches(".md"),
                "scope": found_scope,
                "path": path,
                "content": content,
            }))
        },
    )
    .param(Param::required("name", ParamType::String, "Memory note slug (without path separators, e.g. `db-quirks`)."))
    .param(Param::optional("scope", ParamType::String, "Optional scope: `workspace` or `user`."))
}

fn agent_memory_write() -> Tool {
    Tool::new(
        "agent_memory_write",
        "Creates or updates a portable OpenIDEA shared memory note so all coding agents in this project (or across projects when `scope` is `user`) inherit it.",
        |call| async move {
            call.project.require_trust()?;
            let name = call.str("name")?;
            let scope = parse_scope(call.opt_str("scope")?.as_deref(), Some(McpScope::Workspace))?.unwrap();
            let description = call.opt_str("description")?;
            let category = call.opt_str("category")?;
            let paths = call.str_list("paths")?;
            let content = call.str("content")?;
            let ws = call.root().to_path_buf();
            let home = call.host.home_dir();
            let trusted = call.project.is_trusted();
            let saved = call
                .host
                .blocking(move || {
                    shared_mcp_write(
                        SharedMcpWrite {
                            name: &name,
                            scope,
                            description: description.as_deref(),
                            category: category.as_deref(),
                            paths: &paths,
                            content: &content,
                        },
                        Some(&ws),
                        home.as_deref(),
                        trusted,
                    )
                    .map_err(IdeError::invalid)
                })
                .await?;
            emit_memory_changed(&call);
            Output::json(json!({ "ok": true, "scope": scope, "path": saved }))
        },
    )
    .write()
    .param(Param::required("name", ParamType::String, "Memory note slug (`letters`, `digits`, `-`, `_`)."))
    .param(Param::required("content", ParamType::String, "Markdown body of the memory note."))
    .param(Param::optional("scope", ParamType::String, "Target scope: `workspace` (default, `.openidea/memory`) or `user` (`~/.agents/memory`)."))
    .param(Param::optional("description", ParamType::String, "Short one-line summary stored in YAML frontmatter."))
    .param(Param::optional("category", ParamType::String, "Optional category tag (`user`, `feedback`, `project`, `reference`)."))
    .param(Param::optional("paths", ParamType::StringList, "Optional file glob patterns scoping when the rule applies."))
}

fn agent_memory_delete() -> Tool {
    Tool::new(
        "agent_memory_delete",
        "Deletes a portable OpenIDEA shared memory note by `name` from `workspace` or `user` scope.",
        |call| async move {
            call.project.require_trust()?;
            let name = call.str("name")?;
            let scope = parse_scope(call.opt_str("scope")?.as_deref(), Some(McpScope::Workspace))?.unwrap();
            let ws = call.root().to_path_buf();
            let home = call.host.home_dir();
            let trusted = call.project.is_trusted();
            let deleted = call
                .host
                .blocking(move || {
                    shared_mcp_delete(&name, scope, Some(&ws), home.as_deref(), trusted).map_err(IdeError::invalid)
                })
                .await?;
            if deleted {
                emit_memory_changed(&call);
            }
            Output::json(json!({ "deleted": deleted, "scope": scope }))
        },
    )
    .write()
    .param(Param::required("name", ParamType::String, "Memory note slug to delete."))
    .param(Param::optional("scope", ParamType::String, "Target scope: `workspace` (default) or `user`."))
}
