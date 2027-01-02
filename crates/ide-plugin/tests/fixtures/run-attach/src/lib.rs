use openidea_plugin::{Error, Invocation, Plugin, RunAttachOptions, host, register_plugin};

#[derive(Default)]
struct RunAttachFixture;

impl Plugin for RunAttachFixture {
    fn run_command(&mut self, id: &str, _ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "run" => {
                let mut parts = arg.unwrap_or("server").split_whitespace();
                let config = parts.next().unwrap_or("server");
                let extra: Vec<String> = parts.map(str::to_owned).collect();
                host::start_run(config, &extra, false).map(Some)
            }
            "attach" => {
                let parts: Vec<&str> = arg.unwrap_or("").splitn(5, ' ').collect();
                let run = parts.first().copied().unwrap_or_default();
                let kind = parts.get(1).copied().unwrap_or_default();
                let port: u16 =
                    parts.get(2).and_then(|p| p.parse::<u16>().ok()).ok_or(Error::Invalid("invalid port".into()))?;
                let options = RunAttachOptions {
                    timeout_ms: parts.get(3).and_then(|t| if t.is_empty() { None } else { t.parse().ok() }),
                    module: parts.get(4).copied().filter(|m| !m.is_empty()).map(str::to_owned),
                };
                host::attach_debugger(run, kind, port, &options)?;
                Ok(None)
            }
            "stop" => {
                host::stop_run(arg.unwrap_or_default())?;
                Ok(None)
            }
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

register_plugin!(RunAttachFixture);
