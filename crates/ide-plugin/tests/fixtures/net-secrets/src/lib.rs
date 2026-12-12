use openidea_plugin::{Error, HttpRequest, Invocation, Plugin, host, register_plugin};

#[derive(Default)]
struct NetSecrets;

impl Plugin for NetSecrets {
    fn run_command(&mut self, id: &str, _: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        if id != "fetch" {
            return Err(Error::NotFound(id.into()));
        }
        let request = HttpRequest::post(arg.unwrap_or_default(), b"refresh_token={{secret:refresh}}".as_slice())
            .header("Content-Type", "application/x-www-form-urlencoded");
        let response = host::fetch_stream(&request)?;
        let mut body = Vec::new();
        loop {
            let chunk = response.read(8, 1000)?;
            body.extend_from_slice(&chunk.bytes);
            if chunk.done {
                break;
            }
        }
        let echo_header = response.headers().into_iter().find_map(|(name, value)| (name == "x-echo").then_some(value));
        Ok(Some(format!("{}|{}", echo_header.unwrap_or_default(), String::from_utf8_lossy(&body))))
    }
}

register_plugin!(NetSecrets);
