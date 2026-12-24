use openidea_plugin::{Error, Event, EventKind, Invocation, Plugin, host, register_plugin};

#[derive(Default)]
struct EditorContextFixture {
    seen: Vec<String>,
}

impl Plugin for EditorContextFixture {
    fn run_command(&mut self, id: &str, _inv: &Invocation, _arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "subscribe" => host::subscribe(EventKind::EditorContextChanged).map(|()| None),
            "drain" => Ok(Some(std::mem::take(&mut self.seen).join("\n"))),
            _ => Err(Error::NotFound(id.into())),
        }
    }

    fn handle_events(&mut self, events: &[Event], inv: &Invocation) {
        for event in events {
            if let Event::Other { kind, data } = event
                && kind == "editor-context-changed"
            {
                assert!(inv.editor().is_none(), "semantic-only notification must not reveal the caret");
                self.seen.push(data.clone());
            }
        }
    }
}

register_plugin!(EditorContextFixture);
