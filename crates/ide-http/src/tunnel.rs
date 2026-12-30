//! A TCP connection routed like the HTTP client's requests, for protocols reqwest does not
//! speak (a WebSocket): direct, or through an HTTP proxy's `CONNECT` tunnel.

use base64::Engine;
use hyper_util::client::proxy::matcher::Matcher;
use ide_core::proxy_settings::{ProxyRoute, ProxySettings};
use ide_core::{IdeError, IdeResult};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// The PAC lookup of the system proxy settings; none outside macOS.
#[cfg(target_os = "macos")]
const SYSTEM_PAC: fn(&str) -> Option<ProxyRoute> = crate::system_route;
#[cfg(not(target_os = "macos"))]
const SYSTEM_PAC: fn(&str) -> Option<ProxyRoute> = |_| None;

/// A connection to `url`'s host and port, through the proxy System Settings › HTTP Proxy
/// (or, in Auto mode, the system) routes that host to.
pub async fn connect(url: &reqwest::Url) -> IdeResult<TcpStream> {
    let route = ide_core::proxy_settings::proxy().route(url.host_str());
    connect_with(url, route, SYSTEM_PAC, Matcher::from_system, false).await
}

/// [`connect`] under explicit proxy `settings`; a proxy the tunnel cannot speak to (SOCKS) is skipped and
/// the connection goes direct, as it did before the proxy was consulted at all.
pub async fn connect_best_effort(url: &reqwest::Url, settings: &ProxySettings) -> IdeResult<TcpStream> {
    connect_with(url, settings.route(url.host_str()), SYSTEM_PAC, Matcher::from_system, true).await
}

/// `host:port`; `host_str` already brackets an IPv6 address (the same rule as `pac.rs`'s `authority`).
pub(crate) fn authority(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') { format!("[{host}]:{port}") } else { format!("{host}:{port}") }
}

/// The URI the system proxy settings are asked about: the scheme reqwest would use (`ws` → `http`).
fn system_uri(url: &reqwest::Url) -> IdeResult<http::Uri> {
    let host = url.host_str().ok_or_else(|| IdeError::invalid("the URL has no host"))?;
    let port = url.port_or_known_default().ok_or_else(|| IdeError::invalid("the URL has no port"))?;
    let target = authority(host, port);
    let scheme = if url.scheme() == "wss" || url.scheme() == "https" { "https" } else { "http" };
    format!("{scheme}://{target}/").parse().map_err(|_| IdeError::invalid("invalid host"))
}

/// The proxy `matcher` sends `uri` through, as a URL with its credentials.
pub(crate) fn matcher_via(matcher: &Matcher, uri: &http::Uri) -> Option<String> {
    let intercept = matcher.intercept(uri)?;
    let auth = intercept.raw_auth().map(|(user, password)| format!("{user}:{password}@")).unwrap_or_default();
    let uri = intercept.uri();
    Some(format!(
        "{}://{auth}{}",
        uri.scheme_str().unwrap_or("http"),
        uri.authority().map(|a| a.as_str()).unwrap_or_default()
    ))
}

/// `connect` with the proxy settings' `route`, the PAC lookup and the system matcher injected;
/// `skip_unusable` sends a route the tunnel cannot speak to direct instead of failing.
async fn connect_with(
    url: &reqwest::Url,
    route: ProxyRoute,
    pac: impl FnOnce(&str) -> Option<ProxyRoute> + Send + 'static,
    matcher: impl FnOnce() -> Matcher,
    skip_unusable: bool,
) -> IdeResult<TcpStream> {
    let host = url.host_str().ok_or_else(|| IdeError::invalid("the URL has no host"))?;
    let port = url.port_or_known_default().ok_or_else(|| IdeError::invalid("the URL has no port"))?;
    let target = authority(host, port);
    let proxy = match route {
        ProxyRoute::Direct => None,
        ProxyRoute::Via(via) => Some(via),
        ProxyRoute::System => {
            let uri = system_uri(url)?;
            // On macOS the resolver may run the PAC script (`dnsResolve`), so it stays off the async threads. A
            // script still loading answers with the matcher's route.
            let probe = uri.to_string();
            #[cfg(target_os = "macos")]
            let pac = tokio::task::spawn_blocking(move || pac(&probe))
                .await
                .map_err(|error| IdeError::unavailable(format!("proxy lookup failed: {error}")))?;
            // Nothing to evaluate outside macOS: no hop to the blocking pool.
            #[cfg(not(target_os = "macos"))]
            let pac = pac(&probe);
            match pac {
                Some(ProxyRoute::Via(via)) if via.starts_with("http://") => Some(via),
                Some(ProxyRoute::Direct) => None,
                // No PAC applies, or it names a proxy this tunnel cannot speak to (SOCKS): the matcher's route.
                _ => matcher_via(&matcher(), &uri),
            }
        }
    };
    let proxy = proxy.filter(|proxy| !skip_unusable || proxy.starts_with("http://"));
    let connecting = async {
        let Some(proxy) = proxy else {
            return TcpStream::connect(&target).await.map_err(|error| reach(&target, &error));
        };
        let proxy = reqwest::Url::parse(&proxy).map_err(|_| IdeError::invalid("invalid proxy URL"))?;
        if proxy.scheme() != "http" {
            return Err(IdeError::unavailable(format!(
                "a {} proxy cannot carry this connection; set an HTTP proxy",
                proxy.scheme()
            )));
        }
        let address =
            format!("{}:{}", proxy.host_str().unwrap_or_default(), proxy.port_or_known_default().unwrap_or(80));
        let stream = TcpStream::connect(&address).await.map_err(|error| reach(&address, &error))?;
        let auth = (!proxy.username().is_empty()).then(|| {
            let user = percent_decode(proxy.username());
            let password = percent_decode(proxy.password().unwrap_or_default());
            base64::engine::general_purpose::STANDARD.encode(format!("{user}:{password}"))
        });
        tunnel(stream, &target, auth.as_deref()).await
    };
    tokio::time::timeout(CONNECT_TIMEOUT, connecting)
        .await
        .map_err(|_| IdeError::unavailable(format!("connecting to {target} timed out")))?
}

fn reach(address: &str, error: &std::io::Error) -> IdeError {
    IdeError::unavailable(format!("could not connect to {address}: {error}"))
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let Some(byte) = text.get(i + 1..i + 3).and_then(|hex| u8::from_str_radix(hex, 16).ok())
        {
            out.push(byte);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Asks the proxy on `stream` for a tunnel to `target` (`host:port`).
async fn tunnel(mut stream: TcpStream, target: &str, auth: Option<&str>) -> IdeResult<TcpStream> {
    let auth = auth.map(|auth| format!("Proxy-Authorization: Basic {auth}\r\n")).unwrap_or_default();
    let request = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n{auth}\r\n");
    let failed = |error: std::io::Error| IdeError::unavailable(format!("proxy: {error}"));
    stream.write_all(request.as_bytes()).await.map_err(failed)?;
    // The reply's head only: nothing follows it until this side speaks.
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 8192 || stream.read(&mut byte).await.map_err(failed)? == 0 {
            return Err(IdeError::unavailable("the proxy closed the connection"));
        }
        head.push(byte[0]);
    }
    let status = String::from_utf8_lossy(&head);
    let status = status.lines().next().unwrap_or_default();
    match status.split_whitespace().nth(1) {
        Some("200") => Ok(stream),
        Some("407") => Err(IdeError::unavailable("the proxy needs a login (HTTP Proxy settings)")),
        _ => Err(IdeError::unavailable(format!("the proxy refused the connection: {status}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    /// A proxy that answers `reply` to one CONNECT and then echoes; returns what it was asked.
    async fn proxy(reply: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let task = tokio::spawn(async move {
            let (mut client, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            let mut byte = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                client.read_exact(&mut byte).await.unwrap();
                head.push(byte[0]);
            }
            client.write_all(reply.as_bytes()).await.unwrap();
            let mut echo = [0u8; 5];
            if client.read_exact(&mut echo).await.is_ok() {
                client.write_all(&echo).await.unwrap();
            }
            String::from_utf8(head).unwrap()
        });
        (address, task)
    }

    #[tokio::test]
    async fn a_tunnel_carries_bytes_after_the_proxy_agrees() {
        let (address, asked) = proxy("HTTP/1.1 200 Connection established\r\n\r\n").await;
        let stream = TcpStream::connect(&address).await.unwrap();
        let mut stream = tunnel(stream, "hub.example.com:443", Some("dTpw")).await.unwrap();
        stream.write_all(b"hello").await.unwrap();
        let mut back = [0u8; 5];
        stream.read_exact(&mut back).await.unwrap();
        assert_eq!(&back, b"hello");
        let asked = asked.await.unwrap();
        assert!(asked.starts_with("CONNECT hub.example.com:443 HTTP/1.1\r\n"));
        assert!(asked.contains("Proxy-Authorization: Basic dTpw\r\n"));
    }

    #[tokio::test]
    async fn a_refused_tunnel_says_why() {
        let (address, _) = proxy("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n").await;
        let stream = TcpStream::connect(&address).await.unwrap();
        let error = tunnel(stream, "hub.example.com:443", None).await.unwrap_err();
        assert!(error.message.contains("needs a login"), "{}", error.message);
    }

    use std::sync::{Arc, Mutex};

    fn matcher_via(address: &str) -> impl FnOnce() -> Matcher {
        let address = address.to_owned();
        move || Matcher::builder().all(format!("http://{address}")).build()
    }

    /// The CONNECT line a proxy was asked for, or `None` when nothing connected within a moment.
    async fn asked(task: tokio::task::JoinHandle<String>) -> Option<String> {
        tokio::time::timeout(Duration::from_millis(300), task).await.ok().map(|head| head.unwrap())
    }

    #[tokio::test]
    async fn the_pac_route_wins_over_the_matcher_and_ws_is_looked_up_as_http() {
        let (pac_proxy, pac_asked) = proxy("HTTP/1.1 200 Connection established\r\n\r\n").await;
        let (matcher_proxy, matcher_asked) = proxy("HTTP/1.1 200 Connection established\r\n\r\n").await;
        let seen = Arc::new(Mutex::new(String::new()));
        let recorded = Arc::clone(&seen);
        let pac = move |probe: &str| {
            *recorded.lock().unwrap() = probe.to_owned();
            Some(ProxyRoute::Via(format!("http://{pac_proxy}")))
        };
        let url = reqwest::Url::parse("ws://pac-target.invalid:8080/s").unwrap();
        connect_with(&url, ProxyRoute::System, pac, matcher_via(&matcher_proxy), false).await.unwrap();
        assert_eq!(*seen.lock().unwrap(), "http://pac-target.invalid:8080/");
        assert!(asked(pac_asked).await.unwrap().starts_with("CONNECT pac-target.invalid:8080 HTTP/1.1\r\n"));
        assert_eq!(asked(matcher_asked).await, None, "the matcher's proxy must not be used");
    }

    #[tokio::test]
    async fn wss_is_looked_up_as_https() {
        let (pac_proxy, _) = proxy("HTTP/1.1 200 Connection established\r\n\r\n").await;
        let seen = Arc::new(Mutex::new(String::new()));
        let recorded = Arc::clone(&seen);
        let pac = move |probe: &str| {
            *recorded.lock().unwrap() = probe.to_owned();
            Some(ProxyRoute::Via(format!("http://{pac_proxy}")))
        };
        let url = reqwest::Url::parse("wss://pac-target.invalid/s").unwrap();
        connect_with(&url, ProxyRoute::System, pac, || Matcher::builder().build(), false).await.unwrap();
        assert_eq!(*seen.lock().unwrap(), "https://pac-target.invalid:443/");
    }

    #[tokio::test]
    async fn a_resolved_direct_route_skips_the_matchers_proxy() {
        let (matcher_proxy, matcher_asked) = proxy("HTTP/1.1 200 Connection established\r\n\r\n").await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = reqwest::Url::parse(&format!("ws://{}/s", listener.local_addr().unwrap())).unwrap();
        connect_with(&url, ProxyRoute::System, |_| Some(ProxyRoute::Direct), matcher_via(&matcher_proxy), false)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_millis(300), listener.accept())
            .await
            .expect("no direct connection")
            .unwrap();
        assert_eq!(asked(matcher_asked).await, None, "the matcher's proxy must not be used");
    }

    #[tokio::test]
    async fn a_socks_pac_route_keeps_the_matchers_route() {
        let (matcher_proxy, matcher_asked) = proxy("HTTP/1.1 200 Connection established\r\n\r\n").await;
        let url = reqwest::Url::parse("ws://pac-target.invalid:8080/s").unwrap();
        let pac = |_: &str| Some(ProxyRoute::Via("socks5h://127.0.0.1:1080".into()));
        connect_with(&url, ProxyRoute::System, pac, matcher_via(&matcher_proxy), false).await.unwrap();
        assert!(asked(matcher_asked).await.unwrap().starts_with("CONNECT pac-target.invalid:8080 HTTP/1.1\r\n"));
    }

    #[tokio::test]
    async fn an_unusable_proxy_is_skipped_only_when_asked() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = reqwest::Url::parse(&format!("ws://{}/s", listener.local_addr().unwrap())).unwrap();
        let socks = || ProxyRoute::Via("socks5h://127.0.0.1:1".into());
        let none = || Matcher::builder().build();
        assert!(connect_with(&url, socks(), |_| None, none, false).await.unwrap_err().message.contains("socks5h"));
        connect_with(&url, socks(), |_| None, none, true).await.unwrap();
        listener.accept().await.unwrap();
    }

    #[tokio::test]
    async fn an_ipv6_literal_is_connected_to() {
        let Ok(listener) = TcpListener::bind("[::1]:0").await else { return }; // no IPv6 loopback here
        let url = reqwest::Url::parse(&format!("ws://{}/s", listener.local_addr().unwrap())).unwrap();
        connect_with(&url, ProxyRoute::Direct, |_| None, || Matcher::builder().build(), false).await.unwrap();
        listener.accept().await.unwrap();
        assert_eq!(authority("[::1]", 9), "[::1]:9");
    }

    #[test]
    fn proxy_credentials_are_percent_decoded() {
        assert_eq!(percent_decode("a%40b%3Ac"), "a@b:c");
        assert_eq!(percent_decode("100%"), "100%");
    }
}
