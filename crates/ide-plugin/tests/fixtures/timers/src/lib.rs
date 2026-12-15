use openidea_plugin::providers::{Document, LineMarker, Providers};
use openidea_plugin::{Context, Error, Event, Invocation, Plugin, host, register_plugin};

#[derive(Default)]
struct Timers {
    indexed: Option<String>,
}

impl Plugin for Timers {
    fn activate(&mut self, _ctx: &Context) -> Result<(), Error> {
        if let Ok(Some(spec)) = host::storage::get("arm_on_activate")
            && let Some((timer, ms)) = spec.split_once(' ')
            && let Ok(ms) = ms.parse()
        {
            host::schedule(timer, ms)?;
        }
        Ok(())
    }

    fn run_command(&mut self, id: &str, ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "schedule" => {
                let (timer, ms) = arg.unwrap_or_default().split_once(' ').ok_or(Error::Invalid("<id> <ms>".into()))?;
                host::schedule(timer, ms.parse().map_err(|_| Error::Invalid(ms.into()))?)?;
                Ok(None)
            }
            "refresh-markers" => {
                ctx.project().ok_or("no project")?.refresh_line_markers(arg)?;
                self.indexed = None;
                Ok(None)
            }
            "cancel" => {
                host::cancel_schedule(arg.unwrap_or_default());
                Ok(None)
            }
            "arm-on-activate" => {
                host::storage::set("arm_on_activate", arg.unwrap_or_default())?;
                Ok(None)
            }
            "fired" => host::storage::get("fired"),
            "fired-contexts" => host::storage::get("fired_contexts"),
            _ => Err(Error::NotFound(id.into())),
        }
    }

    fn handle_events(&mut self, events: &[Event], ctx: &Invocation) {
        let mut fired: Vec<String> =
            host::storage::get("fired").unwrap().map(|s| serde_json::from_str(&s).unwrap()).unwrap_or_default();
        let mut contexts: Vec<(String, Option<String>)> = host::storage::get("fired_contexts")
            .unwrap()
            .map(|s| serde_json::from_str(&s).unwrap())
            .unwrap_or_default();
        let project = ctx.project().and_then(|p| p.root().ok());
        for event in events {
            if let Event::Timer(id) = event {
                if let Some(path) = id.strip_prefix("markers:")
                    && let Some(project) = ctx.project().or_else(|| {
                        let mut open = host::projects().ok()?;
                        if open.len() == 1 { open.pop() } else { None }
                    })
                {
                    self.indexed = Some(path.into());
                    let _ = project.refresh_line_markers(Some(path));
                }
                fired.push(id.clone());
                contexts.push((id.clone(), project.clone()));
            }
        }
        host::storage::set("fired", &serde_json::to_string(&fired).unwrap()).unwrap();
        host::storage::set("fired_contexts", &serde_json::to_string(&contexts).unwrap()).unwrap();
    }
}

impl Providers for Timers {
    fn line_markers(&mut self, doc: &Document) -> Vec<LineMarker> {
        if self.indexed.as_ref().is_some_and(|path| std::path::Path::new(&doc.path).ends_with(path)) {
            vec![LineMarker { line: 0, icon: Some("run".into()), tooltip: "Index ready".into(), target: None }]
        } else {
            Vec::new()
        }
    }
}

register_plugin!(Timers, providers);
