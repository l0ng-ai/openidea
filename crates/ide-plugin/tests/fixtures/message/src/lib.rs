//! Message dialogs with the API 1.23 SDK.
use openidea_plugin::{Error, NotificationLevel, Plugin, host, register_plugin};

#[derive(Default)]
struct Fixture;

impl Plugin for Fixture {
    fn run_command(
        &mut self,
        id: &str,
        _invocation: &openidea_plugin::Invocation,
        _arg: Option<&str>,
    ) -> Result<Option<String>, Error> {
        let (kind, title, body) = match id {
            "message-info" => (NotificationLevel::Info, "Run complete", "All tests passed."),
            "message-warning" => (NotificationLevel::Warning, "Check the result", "Some tests were skipped."),
            "message-error" => (NotificationLevel::Error, "Run failed", "Compilation failed."),
            _ => return Err(Error::NotFound(id.into())),
        };
        host::message(kind, title, body)?;
        Ok(None)
    }
}

register_plugin!(Fixture);
