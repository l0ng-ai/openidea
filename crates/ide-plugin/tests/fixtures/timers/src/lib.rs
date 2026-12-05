use openidea_plugin::{Error, Event, Invocation, Plugin, host, register_plugin};

#[derive(Default)]
struct Timers;

impl Plugin for Timers {
    fn run_command(&mut self, id: &str, _ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "schedule" => {
                let (timer, ms) = arg.unwrap_or_default().split_once(' ').ok_or(Error::Invalid("<id> <ms>".into()))?;
                host::schedule(timer, ms.parse().map_err(|_| Error::Invalid(ms.into()))?)?;
                Ok(None)
            }
            "cancel" => {
                host::cancel_schedule(arg.unwrap_or_default());
                Ok(None)
            }
            "fired" => host::storage::get("fired"),
            _ => Err(Error::NotFound(id.into())),
        }
    }

    fn handle_events(&mut self, events: &[Event], _ctx: &Invocation) {
        let mut fired: Vec<String> =
            host::storage::get("fired").unwrap().map(|s| serde_json::from_str(&s).unwrap()).unwrap_or_default();
        for event in events {
            if let Event::Timer(id) = event {
                fired.push(id.clone());
            }
        }
        host::storage::set("fired", &serde_json::to_string(&fired).unwrap()).unwrap();
    }
}

register_plugin!(Timers);
