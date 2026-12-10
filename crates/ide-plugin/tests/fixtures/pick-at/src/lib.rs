//! Minimal API 1.22 fixture for \`ui.pick-at\`.
use openidea_plugin::{Error, PickItem, Plugin, host, register_plugin};

#[derive(Default)]
struct Fixture;

impl Plugin for Fixture {
    fn run_command(
        &mut self,
        id: &str,
        _invocation: &openidea_plugin::Invocation,
        arg: Option<&str>,
    ) -> Result<Option<String>, Error> {
        match id {
            "pick-at" => {
                let path = arg.unwrap_or("C:/work/a.txt");
                let items = [PickItem::new("a", "Alpha").description("first"), PickItem::new("b", "Beta")];
                let picked = host::pick_at("Choose", path, 2, &items)?.unwrap_or_else(|| "none".into());
                Ok(Some(format!("{}:{}", path, picked)))
            }
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

register_plugin!(Fixture);
