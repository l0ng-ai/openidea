//! Native anchored and searchable picker fixture.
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
            "pick-search" => {
                let mut failed = false;
                let keys = host::pick_search("Reviewers", &[PickItem::new("a", "Alpha")], true, |text, cursor| {
                    if text == "fail" && !failed {
                        failed = true;
                        return Err(Error::Failed("Try again".into()));
                    }
                    let item = match cursor {
                        None => PickItem::new(text, text),
                        Some(key) => PickItem::new(key, &format!("{text} (page 2)")),
                    };
                    Ok(openidea_plugin::PickPage {
                        items: vec![item],
                        next: cursor.is_none().then(|| format!("{text}-2")),
                    })
                })?;
                Ok(Some(keys.map_or("none".to_owned(), |keys| keys.join(","))))
            }
            "pick-at" => {
                let path = arg.unwrap_or("C:/work/a.txt");
                let items = [PickItem::new("a", "Alpha").description("first"), PickItem::new("b", "Beta")];
                let picked = host::pick_at("Choose", path, 2, &items)?.unwrap_or_else(|| "none".into());
                Ok(Some(format!("{}:{}", path, picked)))
            }
            "read-key" => Ok(Some(host::read_key()?.unwrap_or_else(|| "none".to_owned()))),
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

register_plugin!(Fixture);
