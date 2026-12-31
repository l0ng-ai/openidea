use openidea_plugin::{Error, Invocation, McpToolVisibility, ToolVisibility, host, mock::MockHost};

struct Notes;

impl McpToolVisibility for Notes {
    fn exposed_tools(&mut self, _: &Invocation) -> Result<Vec<ToolVisibility>, Error> {
        Ok(vec![ToolVisibility {
            name: "find_notes".into(),
            exposed: host::setting_bool("search").unwrap_or(true),
            description: None,
        }])
    }
}

#[test]
fn visibility_reads_settings_and_runtime_changes_are_explicit() {
    let mock = MockHost::install();
    let ctx = mock.invocation();
    assert!(Notes.exposed_tools(&ctx).unwrap()[0].exposed);
    mock.set_setting("search", "false");
    assert!(!Notes.exposed_tools(&ctx).unwrap()[0].exposed);
    assert_eq!(mock.mcp_tools_changes(), 0);
    host::mcp_tools_changed();
    assert_eq!(mock.mcp_tools_changes(), 1);
}
