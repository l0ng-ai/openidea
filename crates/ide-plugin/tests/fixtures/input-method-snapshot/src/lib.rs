use openidea_plugin::{Error, Invocation, Plugin, host, register_plugin};

#[derive(Default)]
struct CurrentInputMethod;

impl Plugin for CurrentInputMethod {
    fn run_command(&mut self, id: &str, _: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        if id != "current" {
            return Err(Error::NotFound(id.into()));
        }
        let current = host::current_input_method()?;
        serde_json::to_string(&current).map(Some).map_err(|e| Error::Failed(e.to_string()))
    }
}

register_plugin!(CurrentInputMethod);
