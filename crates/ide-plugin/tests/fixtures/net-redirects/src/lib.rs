//! Per-request redirect handling (API 1.28): with `follow_redirects(false)` a plugin gets the
//! `3xx` itself, so credentials and request data stay within the endpoint it was configured for.
use openidea_plugin::host::{self, PendingResponse};
use openidea_plugin::{Error, HttpOptions, HttpRequest, Invocation, Plugin, register_plugin};

#[derive(Default)]
struct NetRedirects {
    pending: Option<PendingResponse>,
}

fn parse(arg: Option<&str>) -> Result<(HttpRequest, Option<HttpOptions>), Error> {
    let mut parts = arg.unwrap_or_default().splitn(4, ' ');
    let (Some(mode), Some(method), Some(url)) = (parts.next(), parts.next(), parts.next()) else {
        return Err(Error::Invalid("<default|follow|stop> <method> <url> [body]".into()));
    };
    let options = match mode {
        "default" => None,
        "follow" => Some(HttpOptions::default()),
        "stop" => Some(HttpOptions::default().follow_redirects(false)),
        _ => return Err(Error::Invalid(mode.into())),
    };
    let body = parts.next().map(|body| body.as_bytes().to_vec());
    Ok((HttpRequest { method: method.into(), url: url.into(), body, ..Default::default() }, options))
}

fn describe(status: u16, headers: &[(String, String)], body: &[u8]) -> String {
    let location = headers.iter().find(|(name, _)| name == "location").map_or("", |(_, value)| value);
    format!("{status}|{location}|{}", String::from_utf8_lossy(body))
}

impl Plugin for NetRedirects {
    fn run_command(&mut self, id: &str, _: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "fetch" => {
                let (request, options) = parse(arg)?;
                let response = match options {
                    Some(options) => host::fetch_with_options(&request, &options)?,
                    None => host::fetch(&request)?,
                };
                Ok(Some(describe(response.status, &response.headers, &response.body)))
            }
            "fetch-stream" => {
                let (request, options) = parse(arg)?;
                let stream = match options {
                    Some(options) => host::fetch_stream_with_options(&request, &options)?,
                    None => host::fetch_stream(&request)?,
                };
                let mut body = Vec::new();
                loop {
                    let chunk = stream.read(1024, 1000)?;
                    body.extend_from_slice(&chunk.bytes);
                    if chunk.done {
                        break;
                    }
                }
                Ok(Some(describe(stream.status(), &stream.headers(), &body)))
            }
            "start" => {
                let (request, options) = parse(arg)?;
                self.pending = Some(match options {
                    Some(options) => host::start_fetch_with_options(&request, None, &options)?,
                    None => host::start_fetch(&request, None)?,
                });
                Ok(None)
            }
            "poll" => match self.pending.as_ref().and_then(PendingResponse::poll) {
                Some(outcome) => outcome.map(|r| Some(describe(r.status, &r.headers, &r.body))),
                None => Ok(None),
            },
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

register_plugin!(NetRedirects);
