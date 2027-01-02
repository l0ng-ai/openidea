use openidea_plugin::{
    Error, Invocation, McpProvider, McpToolVisibility, Plugin, ToolVisibility, host, register_plugin,
};

#[derive(Default)]
struct Tools {
    hidden: bool,
    queries: usize,
}

impl Plugin for Tools {
    fn run_command(&mut self, _: &str, _: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        self.hidden = !self.hidden;
        host::mcp_tools_changed();
        Ok(None)
    }
}

impl McpToolVisibility for Tools {
    fn exposed_tools(&mut self, ctx: &Invocation) -> Result<Vec<ToolVisibility>, Error> {
        self.queries += 1;
        if self.hidden {
            return Ok(vec![]);
        }
        match host::setting_string("mode").as_deref() {
            Some("error") => return Err(Error::Failed("visibility failed".into())),
            Some("none") => return Ok(vec![]),
            _ => {}
        }
        let root = ctx.project().ok_or("project required")?.root()?;
        Ok(vec![
            ToolVisibility {
                name: "first".into(),
                exposed: true,
                description: Some(format!("Query {}", self.queries)),
            },
            ToolVisibility { name: "second".into(), exposed: root.ends_with("visible"), description: None },
        ])
    }
}

impl McpProvider for Tools {
    fn call(&mut self, tool: &str, _: &str, _: &Invocation) -> Result<String, Error> {
        Ok(tool.into())
    }
}

register_plugin!(Tools, mcp, mcp_visibility);
