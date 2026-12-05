use openidea_plugin::{ConsoleLinkRule, Error, Event, EventKind, Invocation, Plugin, host, register_plugin};

#[derive(Default)]
struct RunOutputFixture {
    seen: Vec<String>,
}

impl Plugin for RunOutputFixture {
    fn run_command(&mut self, id: &str, _inv: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "open" => Ok(arg.map(str::to_owned)),
            "subscribe" => host::subscribe(EventKind::RunOutput).map(|()| None),
            "set-links" => host::set_console_links(&[ConsoleLinkRule::new(r"SQL:\s+\w+", "open").tooltip("Open SQL")])
                .map(|()| None),
            "set-bad-link" => {
                host::set_console_links(&[ConsoleLinkRule::new(r"SQL:\s+\w+", "undeclared")]).map(|()| None)
            }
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
                && kind == "run-output"
            {
                self.seen.push(data.clone());
            }
        }
    }
}

register_plugin!(RunOutputFixture);
