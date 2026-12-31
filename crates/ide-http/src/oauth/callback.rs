use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// How long the user has to finish in the browser.
const WAIT: Duration = Duration::from_secs(5 * 60);
/// Browsers open connections ahead that they never use: one must not hold up the rest.
const READ: Duration = Duration::from_secs(2);
const MAX_REQUEST: usize = 64 << 10;

// Self-contained English page for the user's browser; never rendered inside the workbench.
const PAGE: &str = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>OpenIDEA</title>\
<style>:root{color-scheme:light dark}body{font-family:system-ui,sans-serif;margin:4em auto;max-width:32em;\
padding:0 1em}h1{font-size:1.25em}</style></head><body><h1>Return to OpenIDEA</h1>\
<p>You can close this tab. OpenIDEA shows whether the sign-in worked.</p></body></html>";

/// A listener on this computer that the web browser is sent back to with the answer of a sign-in.
pub struct Callback {
    v4: TcpListener,
    /// Browsers may resolve `localhost` to `::1`; without IPv6 they fall back.
    v6: Option<TcpListener>,
    path: String,
}

impl Callback {
    /// Listens on `port` (0: any free one) for `path`, which starts with a slash.
    pub async fn bind(port: u16, path: &str) -> IdeResult<Self> {
        if !path.starts_with('/') || !path.bytes().all(|b| b.is_ascii_alphanumeric() || b"/-._~".contains(&b)) {
            return Err(IdeError::invalid("the callback path must be a URL path without a query"));
        }
        let failed = |e: std::io::Error| {
            IdeError::new(ErrorKind::Io, format!("Can't listen for the browser's answer on port {port}: {e}"))
        };
        let v4 = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await.map_err(failed)?;
        let bound = v4.local_addr().map_err(failed)?.port();
        let v6 = TcpListener::bind((Ipv6Addr::LOCALHOST, bound)).await.ok();
        Ok(Self { v4, v6, path: path.to_owned() })
    }

    /// Where the browser is to be sent back to.
    pub fn redirect_uri(&self) -> IdeResult<String> {
        Ok(format!("http://127.0.0.1:{}{}", self.v4.local_addr()?.port(), self.path))
    }

    /// The query the browser comes back with for the sign-in `state`. Anything else that reaches the
    /// port (the tab's icon, another page) is turned away and does not end the wait.
    pub async fn wait(self, state: &str, cancel: &CancellationToken) -> IdeResult<String> {
        tokio::select! {
            query = self.answer(state) => query,
            () = cancel.cancelled() => Err(IdeError::cancelled()),
            () = tokio::time::sleep(WAIT) => {
                Err(IdeError::new(ErrorKind::TimedOut, "The sign-in was not finished in the browser in time"))
            }
        }
    }

    async fn answer(&self, state: &str) -> IdeResult<String> {
        loop {
            let accepted = match &self.v6 {
                Some(v6) => tokio::select! { a = self.v4.accept() => a, a = v6.accept() => a },
                None => self.v4.accept().await,
            };
            let (mut stream, _) =
                accepted.map_err(|e| IdeError::new(ErrorKind::Io, format!("The browser sign-in failed: {e}")))?;
            let target = tokio::time::timeout(READ, read(&mut stream)).await.ok().flatten();
            match target.and_then(|target| query_of(&target, &self.path, state)) {
                Some(query) => {
                    respond(&mut stream, "200 OK", PAGE).await;
                    return Ok(query);
                }
                None => respond(&mut stream, "404 Not Found", "").await,
            }
        }
    }
}

/// The query of the request for `target` if it answers the sign-in `state`.
fn query_of(target: &str, path: &str, state: &str) -> Option<String> {
    let url = reqwest::Url::parse("http://127.0.0.1").ok()?.join(target).ok()?;
    let ours = url.path() == path && url.query_pairs().any(|(name, value)| name == "state" && value == state);
    ours.then(|| url.query().unwrap_or_default().to_owned())
}

/// The address a `GET` asks for.
async fn read(stream: &mut TcpStream) -> Option<String> {
    let mut bytes = Vec::new();
    let mut buffer = [0; 4096];
    while !bytes.windows(4).any(|w| w == b"\r\n\r\n") {
        let count = stream.read(&mut buffer).await.ok()?;
        if count == 0 || bytes.len() + count > MAX_REQUEST {
            return None;
        }
        bytes.extend_from_slice(&buffer[..count]);
    }
    let head = String::from_utf8_lossy(&bytes);
    let mut line = head.lines().next()?.split(' ');
    (line.next() == Some("GET")).then(|| line.next().map(str::to_owned)).flatten()
}

async fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let answer = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = tokio::time::timeout(READ, stream.write_all(answer.as_bytes())).await;
    let _ = stream.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn get(url: &str) -> String {
        let url = reqwest::Url::parse(url).unwrap();
        let mut stream = TcpStream::connect(("127.0.0.1", url.port().unwrap())).await.unwrap();
        let target = format!("{}?{}", url.path(), url.query().unwrap_or_default());
        stream.write_all(format!("GET {target} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes()).await.unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).await.unwrap();
        answer
    }

    #[tokio::test]
    async fn only_the_answer_of_this_sign_in_ends_the_wait() {
        let callback = Callback::bind(0, "/callback").await.unwrap();
        let uri = callback.redirect_uri().unwrap();
        let waiting = tokio::spawn(async move { callback.wait("s1", &CancellationToken::new()).await });
        // A connection the browser opened ahead and never uses.
        let _idle = TcpStream::connect(uri.trim_start_matches("http://").split('/').next().unwrap()).await.unwrap();
        for other in ["/favicon.ico?state=s1", "/callback?code=x&state=other", "/callback?code=x"] {
            let answer = get(&uri.replace("/callback", other)).await;
            assert!(answer.starts_with("HTTP/1.1 404"), "{other}: {answer}");
        }
        let answer = get(&format!("{uri}?code=a%2Bb&state=s1")).await;
        assert!(answer.starts_with("HTTP/1.1 200") && answer.contains("Return to OpenIDEA"), "{answer}");
        assert_eq!(waiting.await.unwrap().unwrap(), "code=a%2Bb&state=s1");
    }

    #[tokio::test]
    async fn a_cancelled_wait_frees_its_port() {
        let callback = Callback::bind(0, "/callback").await.unwrap();
        let port = callback.v4.local_addr().unwrap().port();
        let taken = Callback::bind(port, "/callback").await.err().unwrap();
        assert!(taken.message.contains(&port.to_string()), "{}", taken.message);
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert_eq!(callback.wait("s", &cancel).await.unwrap_err().kind, ErrorKind::Cancelled);
        Callback::bind(port, "/callback").await.unwrap();
        assert!(Callback::bind(0, "/a?b").await.is_err());
    }
}
