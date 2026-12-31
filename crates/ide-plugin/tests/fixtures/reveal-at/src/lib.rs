//! Anchored popup dialog fixture (`views.reveal-at`, API 1.28).
use openidea_plugin::{Error, Plugin, Position, Range, host, register_plugin};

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
            "reveal-at" => {
                let mut parts = arg.unwrap_or("card|/work/a.rs").splitn(2, '|');
                let view = parts.next().unwrap_or("card");
                let path = parts.next().unwrap_or("/work/a.rs");
                let range = Range::new(Position::new(3, 4), Position::new(3, 12));
                host::reveal_view_at(view, path, range)?;
                Ok(Some(format!("{view}:{path}")))
            }
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

register_plugin!(Fixture);
