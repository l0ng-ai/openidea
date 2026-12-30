//! Both ends of a call between plugins: tests install it under several ids, with manifests
//! that expose an API or call one.
use openidea_plugin::host::{self, Child, Command, storage};
use openidea_plugin::{ApiProvider, Error, Invocation, Plugin, Project, register_plugin};

#[derive(Default)]
struct Apis {
    child: Option<Child>,
}

impl Plugin for Apis {
    fn activate(&mut self, _: &openidea_plugin::Context) -> Result<(), Error> {
        storage::set("note", "kept").or_else(|e| if matches!(e, Error::Denied(_)) { Ok(()) } else { Err(e) })
    }

    /// `call`: the argument is `<api> <method> [<params>]`. `start`: runs `cat` and keeps it.
    fn run_command(&mut self, id: &str, ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        if id == "start" {
            self.child = Some(host::start(&Command::new("cat"), None)?);
            return Ok(None);
        }
        let project = ctx.project().ok_or("no project")?;
        Ok(Some(match call(&project, arg.unwrap_or_default()) {
            Ok(answer) => answer,
            Err(e) => format!("{e:?}"),
        }))
    }
}

fn call(project: &Project, line: &str) -> Result<String, Error> {
    let mut words = line.splitn(3, ' ');
    let (api, method) = (words.next().unwrap_or_default(), words.next().unwrap_or_default());
    project.call_plugin_api(api, method, words.next())
}

impl ApiProvider for Apis {
    fn call_api(
        &mut self,
        project: &Project,
        caller: &str,
        api: &str,
        method: &str,
        params: Option<&str>,
    ) -> Result<String, Error> {
        match method {
            "echo" => Ok(format!(
                r#"{{"caller":"{caller}","api":"{api}","root":{:?},"params":{}}}"#,
                // Empty without `project.read`.
                project.root().unwrap_or_default(),
                params.unwrap_or("null")
            )),
            "read" => Ok(format!("{:?}", storage::get("note")?.unwrap_or_default())),
            // The handle was opened with a permission this API may not use.
            "feed" => self.child.as_ref().ok_or("not started")?.write("x").map(|()| "true".into()),
            // Calls on: the params are a JSON string holding `<api> <method>`.
            "forward" => call(project, params.unwrap_or_default().trim_matches('"')),
            "refuse" => Err(Error::Invalid("not today".into())),
            "text" => Ok("not JSON".into()),
            "crash" => panic!("crashed on purpose"),
            "hang" => loop {
                std::hint::spin_loop();
            },
            other => Err(Error::NotFound(other.into())),
        }
    }
}

register_plugin!(Apis, api);
