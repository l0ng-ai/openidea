//! A small document indexer: query files once the owning project's index is ready.
use openidea_plugin::{Error, Event, Invocation, Plugin, host, register_plugin};

#[derive(Default)]
struct IndexSettled;

impl Plugin for IndexSettled {
    fn run_command(&mut self, id: &str, _ctx: &Invocation, _arg: Option<&str>) -> Result<Option<String>, Error> {
        if id != "events" {
            return Err(Error::NotFound(id.into()));
        }
        host::storage::get("events")
    }

    fn handle_events(&mut self, events: &[Event], ctx: &Invocation) {
        let mut received: Vec<serde_json::Value> =
            host::storage::get("events").unwrap().map(|s| serde_json::from_str(&s).unwrap()).unwrap_or_default();
        for event in events {
            if let Event::IndexSettled(settled) = event {
                let project = ctx.project().expect("index-settled must serve its project");
                assert_eq!(project.root().unwrap(), settled.project);
                let mut files = project.find_files("**/*.idx", 100).unwrap();
                files.sort();
                received.push(serde_json::json!({"project": settled.project, "files": files}));
            }
        }
        host::storage::set("events", &serde_json::to_string(&received).unwrap()).unwrap();
    }
}

register_plugin!(IndexSettled);
