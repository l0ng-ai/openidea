use openidea_plugin::{Error, Event, EventKind, Invocation, Plugin, host, register_plugin};

#[derive(Default)]
struct InputMethodFixture {
    seen: Vec<String>,
}

impl Plugin for InputMethodFixture {
    fn run_command(&mut self, id: &str, _inv: &Invocation, _arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "subscribe" => host::subscribe(EventKind::InputMethodChanged).map(|()| None),
            "drain" => Ok(Some(std::mem::take(&mut self.seen).join("\n"))),
            _ => Err(Error::NotFound(id.into())),
        }
    }

    fn handle_events(&mut self, events: &[Event], _inv: &Invocation) {
        for event in events {
            if let Event::Other { kind, data } = event
                && kind == "input-method-changed"
            {
                self.seen.push(data.clone());
            }
        }
    }
}

register_plugin!(InputMethodFixture);
