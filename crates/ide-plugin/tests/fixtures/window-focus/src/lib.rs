use openidea_plugin::{Error, Event, Invocation, Plugin, StatusItem, host, register_plugin};

/// Shows in each window how many times it was announced and its project.
#[derive(Default)]
struct WindowFocusFixture {
    announced: u32,
}

impl Plugin for WindowFocusFixture {
    fn run_command(&mut self, id: &str, _inv: &Invocation, _arg: Option<&str>) -> Result<Option<String>, Error> {
        Err(Error::NotFound(id.into()))
    }

    fn handle_events(&mut self, events: &[Event], inv: &Invocation) {
        for event in events {
            if matches!(event, Event::Other { kind, .. } if kind == "window-focused") {
                self.announced += 1;
                let root = inv.project().and_then(|p| p.root().ok()).unwrap_or_default();
                let text = format!("{} {}", self.announced, root.rsplit('/').next().unwrap_or_default());
                let _ = host::set_window_status_item("project", &StatusItem { text, tooltip: None, command: None });
            }
        }
    }
}

register_plugin!(WindowFocusFixture);
