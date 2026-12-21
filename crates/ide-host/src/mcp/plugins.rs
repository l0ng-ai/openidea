//! Read-only MCP tools for discovering and revealing enabled plugin tool windows.

use super::tool::{Call, Output, Param, ParamType, Tool};
use ide_core::{IdeError, IdeResult};
use serde_json::json;

pub fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "list_plugin_views",
            "Lists tool windows contributed by enabled plugins for this project (such as Kubernetes, diagram, or \
             custom explorer views). Use the returned `pluginId` and `viewId` with `reveal_plugin_view` to bring a \
             plugin tool window to the front.",
            list_plugin_views,
        )
        .param(Param::optional(
            "pluginId",
            ParamType::String,
            "Optional plugin ID filter (for example `dengliu.kubernetes`).",
        )),
        Tool::new(
            "reveal_plugin_view",
            "Brings an enabled plugin's declared tool window to the front in the project window. Requires an open \
             project window. Use `list_plugin_views` to discover valid `pluginId` and `viewId` values.",
            reveal_plugin_view,
        )
        .param(Param::required("pluginId", ParamType::String, "Plugin ID from `list_plugin_views`."))
        .param(Param::required("viewId", ParamType::String, "Declared view ID from `list_plugin_views`.")),
    ]
}

async fn list_plugin_views(call: Call) -> IdeResult<Output> {
    let filter = call.opt_str("pluginId")?;
    let mut views = call.host.plugin_host().map(|plugins| plugins.plugin_views(call.root())).unwrap_or_default();
    if let Some(plugin_id) = filter.as_deref() {
        views.retain(|v| v.plugin_id == plugin_id);
    }
    Output::json(json!({ "views": views }))
}

async fn reveal_plugin_view(call: Call) -> IdeResult<Output> {
    call.needs_window()?;
    let plugin_id = call.str("pluginId")?;
    let view_id = call.str("viewId")?;
    let plugins = call.host.plugin_host().ok_or_else(|| IdeError::unavailable("plugin host is unavailable"))?;
    let revealed = plugins.reveal_plugin_view(call.window(), call.root(), &plugin_id, &view_id)?;
    Output::json(json!({ "revealed": revealed }))
}
