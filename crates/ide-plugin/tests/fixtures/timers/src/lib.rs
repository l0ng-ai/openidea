use openidea_plugin::providers::{Document, LineMarker, Providers};
use openidea_plugin::search::{SearchItem, SearchPage, SearchProvider, SearchTarget};
use openidea_plugin::{Context, Error, Event, Invocation, Plugin, host, register_plugin};

#[derive(Default)]
struct Timers {
    tasks: std::collections::BTreeMap<String, host::Task>,
    child: Option<host::Child>,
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
            "budget" => Ok(Some(task_budget())),
            "begin-task" => {
                let key = arg.unwrap_or_default();
                let task = host::begin_detached_task(key, "Build")?;
                self.tasks.insert(key.into(), task);
                Ok(Some(budget().to_string()))
            }
            "check-task" => {
                let task = &self.tasks[arg.unwrap()];
                task.report(2, Some(2), None);
                Ok(Some(serde_json::json!({"cancelled": task.is_cancelled(), "budget": budget()}).to_string()))
            }
            "spin-task" => {
                let task = &self.tasks[arg.unwrap()];
                for i in 0..100_000 {
                    task.report(i, None, None);
                    if task.is_cancelled() {
                        break;
                    }
                }
                Ok(None)
            }
            "end-task" => {
                self.tasks.remove(arg.unwrap());
                Ok(None)
            }
            "start-child" => {
                self.child = Some(host::start(&host::Command::new("cat"), None)?);
                Ok(None)
            }
            "check-child" => {
                self.child.as_ref().unwrap().write("alive")?;
                Ok(None)
            }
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
            if let Event::Other { kind, data } = event
                && kind == "task-cancelled"
            {
                let id: String = serde_json::from_str(data).unwrap();
                assert!(self.tasks[&id].is_cancelled());
                fired.push(id);
            }
            if let Event::Timer(id) = event {
                if let Some(task) = self.tasks.get(id) {
                    task.report(1, Some(2), Some("Building"));
                }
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
        if doc.path == "budget.txt" {
            let tooltip = budget().to_string();
            return vec![LineMarker { line: 0, icon: None, tooltip, target: None }];
        }
        if self.indexed.as_ref().is_some_and(|path| std::path::Path::new(&doc.path).ends_with(path)) {
            vec![LineMarker { line: 0, icon: Some("run".into()), tooltip: "Index ready".into(), target: None }]
        } else {
            Vec::new()
        }
    }
}

fn budget() -> serde_json::Value {
    let snapshot = host::call_budget();
    serde_json::json!({ "answer_ms": snapshot.answer_ms, "interrupt_ms": snapshot.interrupt_ms })
}

fn task_budget() -> String {
    let initial = budget();
    let repeated = budget();
    let task = host::begin_task("Checking deadlines", false);
    let begun = budget();
    // Simulate work long enough to distinguish report's renewal from begin's.
    std::thread::sleep(std::time::Duration::from_millis(100));
    let before_report = budget();
    task.report(1, Some(1), None);
    serde_json::json!({
        "initial": initial,
        "repeated": repeated,
        "begun": begun,
        "before_report": before_report,
        "reported": budget(),
    })
    .to_string()
}

impl SearchProvider for Timers {
    fn search(&mut self, _: &str, _: &str, _: u32, _: &Invocation) -> Result<SearchPage, Error> {
        let item = SearchItem {
            id: "budget".into(),
            title: "Call budget".into(),
            description: Some(task_budget()),
            target: SearchTarget::Command { id: "budget".into(), arg: None },
        };
        Ok(SearchPage { items: vec![item], has_more: false })
    }
}

register_plugin!(Timers, providers, search);
