use openidea_plugin::{
    ContentDiff, ContentTab, Error, Invocation, McpProvider, Plugin, PluginDataSource, host, register_plugin,
};
#[derive(Default)]
struct DataTools;
impl Plugin for DataTools {
    fn run_command(&mut self, id: &str, ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        if id == "stdio" {
            return Ok(Some(serde_json::to_string(&host::mcp_stdio_command()).unwrap()));
        }
        let p = ctx.project().ok_or("project required")?;
        match id {
            "upsert" => {
                let source: PluginDataSource =
                    serde_json::from_str(arg.unwrap()).map_err(|e| Error::Invalid(e.to_string()))?;
                p.upsert_data_source(&source)?;
            }
            "remove" => p.remove_data_source(arg.unwrap_or("local"))?,
            "table-schema" => {
                let value: serde_json::Value = serde_json::from_str(arg.ok_or("table reference required")?)
                    .map_err(|e| Error::Invalid(e.to_string()))?;
                // Accept both the table-menu selection and a direct reference for callers/tests.
                let table =
                    serde_json::from_value(value.get("tables").and_then(|v| v.get(0)).unwrap_or(&value).clone())
                        .map_err(|e| Error::Invalid(e.to_string()))?;
                let schema = p.database_table_schema(&table)?;
                return Ok(Some(serde_json::to_string(&schema).unwrap()));
            }
            "sources" => return Ok(Some(serde_json::to_string(&p.data_sources()?).unwrap())),
            "connected-sources" => return Ok(Some(serde_json::to_string(&p.connected_data_sources()?).unwrap())),
            "list-schemas" => {
                let source_id = arg.ok_or("sourceId required")?;
                return Ok(Some(serde_json::to_string(&p.database_schemas(source_id)?).unwrap()));
            }
            "list-tables" => {
                let value: serde_json::Value = serde_json::from_str(arg.ok_or("sourceId and schema required")?)
                    .map_err(|e| Error::Invalid(e.to_string()))?;
                let source_id = value["sourceId"].as_str().ok_or("sourceId required")?;
                let schema = value["schema"].as_str().ok_or("schema required")?;
                return Ok(Some(serde_json::to_string(&p.database_tables(source_id, schema)?).unwrap()));
            }
            "execute-query" => {
                let value: serde_json::Value = serde_json::from_str(arg.ok_or("query request required")?)
                    .map_err(|e| Error::Invalid(e.to_string()))?;
                let source_id = value["sourceId"].as_str().ok_or("sourceId required")?;
                let sql = value["sql"].as_str().ok_or("sql required")?;
                let max_rows = value["maxRows"].as_u64().map(|n| n as u32);
                return Ok(Some(serde_json::to_string(&p.database_execute_query(source_id, sql, max_rows)?).unwrap()));
            }
            "credential" => p.set_data_source_credential("local", arg.unwrap_or("secret"))?,
            "connect" => p.connect_data_source(arg.unwrap_or("local"))?,
            _ => return Err(Error::NotFound(id.into())),
        }
        Ok(None)
    }
}
impl McpProvider for DataTools {
    fn call(&mut self, tool: &str, arguments: &str, ctx: &Invocation) -> Result<String, Error> {
        match tool {
            "spin" => loop {
                std::hint::spin_loop();
            },
            "denied" => {
                host::run_process("sh", &[], None)?;
                Ok("unexpected".into())
            }
            "present" | "launch" | "launch_unconfirmed" | "launch_read_only" => {
                let args: serde_json::Value =
                    serde_json::from_str(arguments).map_err(|e| Error::Invalid(e.to_string()))?;
                let action = args["text"].as_str().unwrap_or_default();
                match action {
                    "reveal-view" => host::reveal_view("panel")?,
                    "reveal-dialog" => host::reveal_view("popup")?,
                    "post-message" => host::post_view_message("panel", "hello")?,
                    "open-diff" => host::open_diff(
                        &ContentDiff {
                            left: "a\n".into(),
                            right: "b\n".into(),
                            left_label: Some("Left".into()),
                            right_label: Some("Right".into()),
                            title: Some("Diff".into()),
                        },
                        Some("a.txt"),
                    )?,
                    "open-location" => host::open_location("db.sqlite", 0, 0)?,
                    "output-reveal" => {
                        host::output_append("mcp-out", "line\n")?;
                        host::output_reveal("mcp-out")?;
                    }
                    "open-content-tab" => host::open_content_tab(&ContentTab {
                        key: "mcp-tab".into(),
                        title: "MCP Tab".into(),
                        file_name: Some("tab.txt".into()),
                        language: Some("text".into()),
                        content: "hello".into(),
                        read_only: true,
                        actions: Vec::new(),
                    })?,
                    "confirm" => {
                        let _ = host::confirm("Confirm?", "Should stay blocked")?;
                    }
                    "exec-cmd" => {
                        let _ = host::execute_command("plugin.test.data-tools.sources", None)?;
                    }
                    action if action.starts_with("exec:") => {
                        let _ = host::execute_command(&action["exec:".len()..], Some("configuration"))?;
                    }
                    other => return Err(Error::Invalid(format!("unknown action {other}"))),
                }
                Ok(format!("ok:{action}"))
            }
            _ => Ok(format!("{}:{}:{}", tool, ctx.project().ok_or("project required")?.root()?, arguments)),
        }
    }
}
register_plugin!(DataTools, mcp);
