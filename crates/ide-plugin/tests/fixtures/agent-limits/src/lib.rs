use openidea_plugin::{Error, Event, EventKind, Invocation, Plugin, host, register_plugin};

#[derive(Default)]
struct AgentLimitsFixture {
    seen: Vec<String>,
}

impl Plugin for AgentLimitsFixture {
    fn run_command(&mut self, id: &str, _inv: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "limits" => {
                let provider = arg.unwrap_or("codex");
                let limits = host::agent_usage_limits(provider)?;
                let json = serde_json::to_string(&limits).map_err(|e| Error::Failed(e.to_string()))?;
                Ok(Some(json))
            }
            "subscribe" => host::subscribe(EventKind::AgentLimitsChanged).map(|()| None),
            "drain" => {
                let out = std::mem::take(&mut self.seen).join("\n");
                Ok(Some(out))
            }
            _ => Err(Error::NotFound(id.into())),
        }
    }

    fn handle_events(&mut self, events: &[Event], _inv: &Invocation) {
        for event in events {
            if let Event::Other { kind, data } = event
                && kind == "agent-limits-changed"
            {
                self.seen.push(data.clone());
            }
        }
    }
}

register_plugin!(AgentLimitsFixture);
