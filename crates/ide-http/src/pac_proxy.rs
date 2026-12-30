//! A local HTTP proxy for child processes, which can't evaluate a macOS PAC script themselves:
//! with a PAC active in Auto mode their `HTTP(S)_PROXY` point here, and each connection takes
//! the route [`crate::system_route`] gives the IDE's own requests.
//!
//! It has no credentials: a 407 of the upstream proxy goes back to the child. A `SOCKS` answer is
//! forwarded over SOCKS5 without authentication, as reqwest does for the IDE.

use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::connect::proxy::SocksV5;
use hyper_util::client::proxy::matcher::Matcher;
use ide_core::proxy_settings::{ProxyMode, ProxyRoute};
use parking_lot::Mutex;
use std::io;
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tower_service::Service;

const MAX_HEAD: usize = 64 * 1024;
const HEAD_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

type Router = Arc<dyn Fn(&str) -> ProxyRoute + Send + Sync>;

/// The forwarder's URL while Auto mode follows a PAC. Started on first use and kept for the
/// IDE's lifetime.
pub fn child_proxy_url() -> Option<String> {
    static URL: Mutex<Option<String>> = Mutex::new(None);
    if ide_core::proxy_settings::proxy().mode != ProxyMode::Auto || !crate::pac::pac_active() {
        return None;
    }
    let mut url = URL.lock();
    if url.is_none() {
        *url = start(Arc::new(route)).inspect_err(|e| tracing::warn!("PAC forwarder: {e}")).ok();
    }
    url.clone()
}

fn route(url: &str) -> ProxyRoute {
    crate::system_route(url).unwrap_or_else(|| {
        // The PAC was turned off after the child started.
        let via = url.parse().ok().and_then(|uri| crate::tunnel::matcher_via(&Matcher::from_system(), &uri));
        via.map_or(ProxyRoute::Direct, ProxyRoute::Via)
    })
}

/// Listens on a random loopback port, on a thread of its own: callers may have no runtime.
fn start(router: Router) -> io::Result<String> {
    let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let url = format!("http://{}", listener.local_addr()?);
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    std::thread::Builder::new().name("ide-http-pac-proxy".into()).spawn(move || {
        runtime.block_on(async move {
            let Ok(listener) = TcpListener::from_std(listener) else { return };
            loop {
                match listener.accept().await {
                    Ok((client, _)) => drop(tokio::spawn(serve(client, Arc::clone(&router)))),
                    // Out of file descriptors: accept fails again at once until some are closed.
                    Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                }
            }
        });
    })?;
    Ok(url)
}

/// One request: a `CONNECT` tunnel, or a plain HTTP request that closes its connection.
async fn serve(mut client: TcpStream, router: Router) {
    let Ok(Ok(received)) = tokio::time::timeout(HEAD_TIMEOUT, read_head(&mut client)).await else { return };
    let Some((head, body)) = received else { return refuse(&mut client, "400 Bad Request").await };
    let Some(request) = Request::parse(&head) else { return refuse(&mut client, "400 Bad Request").await };
    let Ok((mut upstream, through_proxy)) = connect(&request, router).await else {
        return refuse(&mut client, "502 Bad Gateway").await;
    };
    let sent = async {
        match (request.connect, through_proxy) {
            // The proxy's own answer goes back, a 407 included.
            (true, true) => upstream.write_all(&head).await?,
            (true, false) => client.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").await?,
            (false, _) => upstream.write_all(&request.forwarded_head(through_proxy)).await?,
        }
        upstream.write_all(&body).await
    };
    if sent.await.is_err() {
        return;
    }
    if request.connect {
        let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    } else {
        respond(client, upstream).await;
    }
}

/// The request's head and what followed it; `None` when there is no valid end in reach.
async fn read_head(client: &mut TcpStream) -> io::Result<Option<(Vec<u8>, Vec<u8>)>> {
    let mut head = Vec::new();
    while head.len() <= MAX_HEAD {
        let seen = head.len().saturating_sub(3);
        if client.read_buf(&mut head).await? == 0 {
            // A port check or a pooled connection the child never used.
            return if head.is_empty() { Err(io::ErrorKind::UnexpectedEof.into()) } else { Ok(None) };
        }
        if let Some(end) = head[seen..].windows(4).position(|w| w == b"\r\n\r\n") {
            let body = head.split_off(seen + end + 4);
            return Ok(Some((head, body)));
        }
    }
    Ok(None)
}

async fn refuse(client: &mut TcpStream, status: &str) {
    let answer = format!("HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    let _ = client.write_all(answer.as_bytes()).await;
    let _ = client.shutdown().await;
}

struct Request<'a> {
    connect: bool,
    method: &'a str,
    /// What is asked for, as sent: `host:port` of a `CONNECT`, else an `http://` URL.
    target: &'a str,
    version: &'a str,
    url: reqwest::Url,
    headers: Vec<(&'a [u8], &'a [u8])>,
}

impl<'a> Request<'a> {
    /// `None` for anything but a proxy request. An `https://` URL outside `CONNECT` is refused
    /// too: forwarding it would send its headers in clear text.
    fn parse(head: &'a [u8]) -> Option<Self> {
        let mut lines =
            head.strip_suffix(b"\r\n\r\n")?.split(|&b| b == b'\n').map(|l| l.strip_suffix(b"\r").unwrap_or(l));
        let mut words = std::str::from_utf8(lines.next()?).ok()?.split(' ');
        let (method, target, version) = (words.next()?, words.next()?, words.next()?);
        if words.next().is_some() || !version.starts_with("HTTP/1.") {
            return None;
        }
        let connect = method == "CONNECT";
        let url = if connect { format!("https://{target}/") } else { target.to_owned() };
        let url = reqwest::Url::parse(&url).ok()?;
        if !connect && url.scheme() != "http" || !url.has_host() {
            return None;
        }
        let headers = lines
            .map(|line| line.iter().position(|&b| b == b':').map(|colon| (&line[..colon], line)))
            .collect::<Option<_>>()?;
        Some(Self { connect, method, target, version, url, headers })
    }

    /// The target's name or address, without the brackets of an IPv6 one.
    fn host(&self) -> &str {
        self.url.host_str().unwrap_or_default().trim_matches(['[', ']'])
    }

    fn port(&self) -> u16 {
        self.url.port_or_known_default().unwrap_or(80)
    }

    /// A plain request's head for the next hop: the whole URL for a proxy, its path for the
    /// server. The connection ends with the response, because the child may send its next
    /// request, for another host, down the same one.
    fn forwarded_head(&self, through_proxy: bool) -> Vec<u8> {
        let after_scheme = self.target.split_once("://").map_or(self.target, |(_, rest)| rest);
        let (authority, path) = after_scheme.split_at(after_scheme.find(['/', '?']).unwrap_or(after_scheme.len()));
        let slash = if path.starts_with('/') { "" } else { "/" };
        let target = if through_proxy { self.target.to_owned() } else { format!("{slash}{path}") };
        // The target names the host, whatever the child's own `Host` says (RFC 9112, 3.2.2).
        let host = authority.rsplit_once('@').map_or(authority, |(_, host)| host);
        let mut head = format!("{} {target} {}\r\nHost: {host}\r\n", self.method, self.version).into_bytes();
        let named = |name: &[u8], list: &[&str]| list.iter().any(|n| name.eq_ignore_ascii_case(n.as_bytes()));
        for (name, line) in &self.headers {
            let replaced = named(name, &["Host", "Connection", "Proxy-Connection", "Keep-Alive"]);
            if !replaced && (through_proxy || !named(name, &["Proxy-Authorization"])) {
                head.extend_from_slice(line);
                head.extend_from_slice(b"\r\n");
            }
        }
        head.extend_from_slice(b"Connection: close\r\n\r\n");
        head
    }
}

/// Opens the request's next hop; `true` when that is an HTTP proxy, which wants the request
/// addressed to it.
async fn connect(request: &Request<'_>, router: Router) -> io::Result<(TcpStream, bool)> {
    let (host, port) = (request.host(), request.port());
    // A child whose own `NO_PROXY` lacks this computer still reaches it.
    let route = if crate::pac::is_loopback(&request.url) {
        ProxyRoute::Direct
    } else {
        // The script may resolve names (`dnsResolve`), so it stays off this thread.
        let url = request.url.to_string();
        tokio::task::spawn_blocking(move || router(&url)).await?
    };
    let connecting = async {
        let ProxyRoute::Via(via) = route else { return Ok((dial(host, port).await?, false)) };
        let via = reqwest::Url::parse(&via).map_err(io::Error::other)?;
        let proxy = (via.host_str().unwrap_or_default().trim_matches(['[', ']']), via.port_or_known_default());
        match via.scheme() {
            "http" => Ok((dial(proxy.0, proxy.1.unwrap_or(80)).await?, true)),
            // The connector reqwest uses: no login, and the proxy resolves the name.
            "socks5h" => {
                let proxy = via.as_str().parse().map_err(io::Error::other)?;
                let stream = SocksV5::new(proxy, connector()).call(uri(host, port)?).await.map_err(io::Error::other)?;
                Ok((stream.into_inner(), false))
            }
            other => Err(io::Error::other(format!("a {other} proxy is not supported"))),
        }
    };
    tokio::time::timeout(CONNECT_TIMEOUT, connecting).await?
}

/// Tries a name's IPv4 addresses soon after its IPv6 ones, as reqwest does: a child would, too.
async fn dial(host: &str, port: u16) -> io::Result<TcpStream> {
    Ok(connector().call(uri(host, port)?).await.map_err(io::Error::other)?.into_inner())
}

fn connector() -> HttpConnector {
    let mut tcp = HttpConnector::new();
    tcp.enforce_http(false);
    tcp
}

fn uri(host: &str, port: u16) -> io::Result<http::Uri> {
    format!("https://{}", crate::tunnel::authority(host, port)).parse().map_err(io::Error::other)
}

/// Sends the rest of the request's body and the response, until the server ends that.
async fn respond(mut client: TcpStream, mut upstream: TcpStream) {
    let (mut from_client, mut to_client) = client.split();
    let (mut from_upstream, mut to_upstream) = upstream.split();
    let body = async {
        let _ = tokio::io::copy(&mut from_client, &mut to_upstream).await;
        let _ = to_upstream.shutdown().await;
        std::future::pending::<()>().await;
    };
    tokio::select! {
        _ = tokio::io::copy(&mut from_upstream, &mut to_client) => {}
        () = body => {}
    }
    let _ = to_client.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pac::tests::Script;
    use std::io::{Read, Write};
    use std::net::{TcpListener as StdListener, TcpStream as StdStream};

    type Seen = Arc<Mutex<Vec<String>>>;

    fn read_head(stream: &mut StdStream) -> String {
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap_or(0) == 1 {
            head.push(byte[0]);
        }
        String::from_utf8(head).unwrap()
    }

    fn listen(serve: impl Fn(StdStream) + Send + Clone + 'static) -> u16 {
        let listener = StdListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let serve = serve.clone();
                std::thread::spawn(move || serve(stream));
            }
        });
        port
    }

    /// Answers with `name` what a tunnel sends, and each HTTP request, whose head and body it records.
    fn endpoint(name: &'static str, tunnel_first: bool) -> (u16, Seen) {
        let seen = Seen::default();
        let recorded = Arc::clone(&seen);
        let port = listen(move |mut stream| {
            let mut head = read_head(&mut stream);
            if tunnel_first && head.starts_with("CONNECT ") {
                recorded.lock().push(head);
                stream.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").unwrap();
                head = read_head(&mut stream);
            }
            let length = head.lines().find_map(|l| l.strip_prefix("Content-Length: ")?.parse().ok()).unwrap_or(0);
            let mut body = vec![0u8; length];
            stream.read_exact(&mut body).unwrap();
            recorded.lock().push(head + &String::from_utf8(body).unwrap());
            let answer =
                format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{name}", name.len());
            let _ = stream.write_all(answer.as_bytes());
        });
        (port, seen)
    }

    fn forwarder(route: impl Fn(&str) -> ProxyRoute + Send + Sync + 'static) -> String {
        start(Arc::new(route)).unwrap().strip_prefix("http://").unwrap().to_owned()
    }

    /// Everything the forwarder at `address` answers to `request`.
    fn send(address: &str, request: &str) -> String {
        let mut stream = StdStream::connect(address).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        answer
    }

    /// A request through a tunnel to `target`.
    fn send_through_tunnel(address: &str, target: &str) -> String {
        let mut stream = StdStream::connect(address).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        // The first bytes of the tunnel come with the head.
        write!(stream, "CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\nGET /tunnelled HTTP/1.1\r\n\r\n").unwrap();
        assert_eq!(read_head(&mut stream), "HTTP/1.1 200 Connection established\r\n\r\n");
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        answer
    }

    #[tokio::test]
    async fn each_connection_takes_the_scripts_route() {
        let (proxy, proxied) = endpoint("proxy", true);
        let (server, served) = endpoint("server", false);
        let script = Script::loaded(&format!(
            r#"function FindProxyForURL(url, host) {{
                return host == "direct.invalid" ? "DIRECT" : "PROXY 127.0.0.1:{proxy}";
            }}"#
        ))
        .await;
        let address = forwarder(move |url| script.route(url, None));

        assert!(send_through_tunnel(&address, "proxied.invalid:443").ends_with("proxy"));
        assert_eq!(
            std::mem::take(&mut *proxied.lock()),
            [
                "CONNECT proxied.invalid:443 HTTP/1.1\r\nHost: proxied.invalid:443\r\n\r\n",
                "GET /tunnelled HTTP/1.1\r\n\r\n"
            ]
        );
        // Its own lookup of the name fails: the proxy isn't asked.
        for request in ["CONNECT direct.invalid:443", "GET http://direct.invalid/"] {
            assert!(send(&address, &format!("{request} HTTP/1.1\r\n\r\n")).starts_with("HTTP/1.1 502 "));
        }
        assert!(proxied.lock().is_empty());

        // Plain HTTP: the whole URL and the child's credentials for the proxy, neither for the server.
        let post = |url: &str| {
            format!(
                "POST {url} HTTP/1.1\r\nHost: h\r\nProxy-Authorization: Basic eA==\r\nProxy-Connection: Keep-Alive\r\n\
                 Content-Length: 4\r\n\r\nbody"
            )
        };
        assert!(send(&address, &post("http://proxied.invalid/a?b=%2F..")).ends_with("proxy"));
        assert_eq!(
            std::mem::take(&mut *proxied.lock()),
            [
                "POST http://proxied.invalid/a?b=%2F.. HTTP/1.1\r\nHost: proxied.invalid\r\nProxy-Authorization: Basic eA==\r\n\
              Content-Length: 4\r\nConnection: close\r\n\r\nbody"
            ]
        );
        assert!(send(&address, &post(&format!("http://u:p@127.0.0.1:{server}?q"))).ends_with("server"));
        assert_eq!(
            std::mem::take(&mut *served.lock()),
            [format!(
                "POST /?q HTTP/1.1\r\nHost: 127.0.0.1:{server}\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbody"
            )]
        );

        // This computer is reached directly, whatever the script says.
        assert!(send_through_tunnel(&address, &format!("127.0.0.1:{server}")).ends_with("server"));
        assert_eq!(std::mem::take(&mut *served.lock()), ["GET /tunnelled HTTP/1.1\r\n\r\n"]);
        for host in ["localhost", "0.0.0.0", "[::ffff:127.0.0.1]"] {
            assert!(
                send(&address, &format!("GET http://{host}:{server}/ HTTP/1.0\r\n\r\n")).ends_with("server"),
                "{host}"
            );
            let head = served.lock().pop().unwrap();
            assert_eq!(head, format!("GET / HTTP/1.0\r\nHost: {host}:{server}\r\nConnection: close\r\n\r\n"));
        }
        assert!(proxied.lock().is_empty());
    }

    /// As the IDE's own requests: the manual proxy stands in for a script that isn't there.
    #[tokio::test]
    async fn a_loading_or_failed_script_leaves_the_manual_proxy() {
        let (manual, by_manual) = endpoint("manual", true);
        let (proxy, _) = endpoint("proxy", true);
        let (script, release) =
            Script::loading(&format!(r#"function FindProxyForURL(u, h) {{ return "PROXY 127.0.0.1:{proxy}"; }}"#));
        let route = script.clone();
        let address = forwarder(move |url| route.route(url, Some(manual)));
        assert!(send(&address, "GET http://a.invalid/ HTTP/1.1\r\n\r\n").ends_with("manual"));
        assert!(send_through_tunnel(&address, "a.invalid:443").ends_with("manual"));
        assert_eq!(by_manual.lock().len(), 3);
        release();
        script.wait().await;
        assert!(send(&address, "GET http://a.invalid/ HTTP/1.1\r\n\r\n").ends_with("proxy"));
        assert!(send_through_tunnel(&address, "a.invalid:443").ends_with("proxy"));

        let failed = Script::failed().await;
        let address = forwarder(move |url| failed.route(url, Some(manual)));
        assert!(send(&address, "GET http://a.invalid/ HTTP/1.1\r\n\r\n").ends_with("manual"));
        assert!(send_through_tunnel(&address, "a.invalid:443").ends_with("manual"));
    }

    #[test]
    fn a_proxy_that_wants_a_login_answers_the_child() {
        const ANSWER: &str = "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"corp\"\r\n\
                              Content-Length: 5\r\nConnection: close\r\n\r\nlogin";
        let proxy = listen(|mut stream| {
            read_head(&mut stream);
            let _ = stream.write_all(ANSWER.as_bytes());
        });
        let address = forwarder(move |_| ProxyRoute::Via(format!("http://127.0.0.1:{proxy}")));
        assert_eq!(send(&address, "CONNECT a.invalid:443 HTTP/1.1\r\nHost: a.invalid:443\r\n\r\n"), ANSWER);
        assert_eq!(send(&address, "GET http://a.invalid/ HTTP/1.1\r\nHost: a.invalid\r\n\r\n"), ANSWER);
    }

    #[test]
    fn a_socks_route_is_forwarded_with_the_name_unresolved() {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&asked);
        let socks = listen(move |mut stream| {
            let mut hello = [0u8; 3];
            stream.read_exact(&mut hello).unwrap();
            assert_eq!(hello, [5, 1, 0]);
            stream.write_all(&[5, 0]).unwrap();
            let mut request = [0u8; 5];
            stream.read_exact(&mut request).unwrap();
            assert_eq!(request[..4], [5, 1, 0, 3], "a name, not an address");
            let mut rest = vec![0u8; usize::from(request[4]) + 2];
            stream.read_exact(&mut rest).unwrap();
            recorded.lock().push(rest);
            stream.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0]).unwrap();
            let line = read_head(&mut stream).lines().next().unwrap().to_owned();
            let _ = write!(stream, "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{line}");
        });
        let address = forwarder(move |_| ProxyRoute::Via(format!("socks5h://127.0.0.1:{socks}")));
        assert!(send_through_tunnel(&address, "a.invalid:443").ends_with("GET /tunnelled HTTP/1.1"));
        assert!(send(&address, "GET http://a.invalid/x HTTP/1.1\r\n\r\n").ends_with("GET /x HTTP/1.1"));
        assert_eq!(*asked.lock(), [b"a.invalid\x01\xbb".to_vec(), b"a.invalid\x00\x50".to_vec()]);
    }

    #[test]
    fn what_cannot_be_forwarded_is_refused() {
        let closed = StdListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let address = forwarder(move |_| ProxyRoute::Via(format!("http://127.0.0.1:{closed}")));
        let long = format!("GET http://a.invalid/ HTTP/1.1\r\nX: {}", "x".repeat(MAX_HEAD));
        for request in [
            "nonsense\r\n\r\n",
            "GET /path HTTP/1.1\r\nHost: a.invalid\r\n\r\n",
            // Its headers would leave in clear text.
            "GET https://a.invalid/ HTTP/1.1\r\nAuthorization: x\r\n\r\n",
            &long,
        ] {
            assert!(send(&address, request).starts_with("HTTP/1.1 400 "), "{:.40}", request);
        }
        for request in ["CONNECT a.invalid:443 HTTP/1.1\r\n\r\n", "GET http://a.invalid/ HTTP/1.1\r\n\r\n"] {
            assert!(send(&address, request).starts_with("HTTP/1.1 502 "), "{request}");
        }
    }

    #[test]
    fn a_slow_script_holds_up_only_its_own_connection() {
        let (server, _) = endpoint("server", false);
        let (release, wait) = std::sync::mpsc::channel::<()>();
        let wait = Mutex::new(wait);
        let address = forwarder(move |_| {
            let _ = wait.lock().recv();
            ProxyRoute::Via("ftp://unsupported".into())
        });
        let slow = std::thread::spawn({
            let address = address.clone();
            move || send(&address, "GET http://slow.invalid/ HTTP/1.1\r\n\r\n")
        });
        assert!(send(&address, &format!("GET http://127.0.0.1:{server}/ HTTP/1.1\r\n\r\n")).ends_with("server"));
        assert!(!slow.is_finished());
        drop(release);
        assert!(slow.join().unwrap().starts_with("HTTP/1.1 502 "));
    }
}
