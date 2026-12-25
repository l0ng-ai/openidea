use openidea_plugin::{Error, Event, EventKind, Invocation, Plugin, RunMetricsEvent, host, register_plugin};

#[derive(Default)]
struct RunMetricsFixture {
    seen: Vec<RunMetricsEvent>,
}

impl Plugin for RunMetricsFixture {
    fn run_command(&mut self, id: &str, _inv: &Invocation, _arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "subscribe" => host::subscribe(EventKind::RunMetrics)?,
            "unsubscribe" => host::unsubscribe(EventKind::RunMetrics),
            "drain" => return Ok(Some(serde_json::to_string(&std::mem::take(&mut self.seen)).unwrap())),
            _ => return Err(Error::NotFound(id.into())),
        }
        Ok(None)
    }

    fn handle_events(&mut self, events: &[Event], _inv: &Invocation) {
        for event in events {
            if let Event::Other { kind, data } = event
                && kind == "run-metrics"
            {
                self.seen.push(serde_json::from_str(data).expect("invalid run-metrics payload"));
            }
        }
    }
}

register_plugin!(RunMetricsFixture);
