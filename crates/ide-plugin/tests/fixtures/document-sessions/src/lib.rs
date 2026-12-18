use openidea_plugin::{
    ContentAction, ContentTab, ContentTabAction, ContentTabReply, Error, Event, Invocation, Plugin, host,
    register_plugin,
};

#[derive(Default)]
struct DocumentSessions;

impl Plugin for DocumentSessions {
    fn run_command(&mut self, id: &str, _ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "open" => {
                host::open_content_tab(&ContentTab {
                    key: arg.unwrap_or("session-1").into(),
                    title: "Secret Note".into(),
                    content: String::new(),
                    read_only: true,
                    actions: vec![
                        ContentAction { id: "fetch".into(), label: "Load".into(), ..Default::default() },
                        ContentAction { id: "release".into(), label: "Close".into(), ..Default::default() },
                        ContentAction { id: "save".into(), label: "Save".into(), save: true, ..Default::default() },
                    ],
                    ..Default::default()
                })?;
                Ok(None)
            }
            _ => Err(Error::NotFound(id.into())),
        }
    }

    fn handle_events(&mut self, events: &[Event], _ctx: &Invocation) {
        for event in events {
            if let Event::Other { kind, data } = event
                && kind == "content-tab-action"
                && let Ok(action) = serde_json::from_str::<ContentTabAction>(data)
            {
                let reply = match action.action.as_str() {
                    "fetch" => ContentTabReply {
                        content: Some("loaded body".into()),
                        read_only: Some(false),
                        ..Default::default()
                    },
                    "save" | "release" => ContentTabReply { saved: Some(true), ..Default::default() },
                    _ => ContentTabReply {
                        error: Some(format!("unknown action {}", action.action)),
                        ..Default::default()
                    },
                };
                let _ = host::reply_content_tab(&action.request_id, &reply);
            }
        }
    }
}

register_plugin!(DocumentSessions);
