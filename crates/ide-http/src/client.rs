//! The one place the backend builds an HTTP client: TLS with the platform's
//! certificates, timeouts, and the proxy of System Settings › HTTP Proxy.

use ide_core::proxy_settings::{ProxyMode, ProxyRoute, ProxySettings};
use ide_core::{CancellationToken, IdeError, IdeResult};
use parking_lot::Mutex;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// `builder` routed as `proxy` says: direct, the system's proxy (reqwest's
/// default, plus the macOS PAC script when configured and no `*_PROXY` env var
/// is set), or the manual proxy except for the "No proxy for" hosts.
pub fn with_proxy(builder: reqwest::ClientBuilder, proxy: &ProxySettings) -> reqwest::ClientBuilder {
    match proxy.mode {
        #[cfg(target_os = "macos")]
        ProxyMode::Auto => crate::pac::with_system_proxy(builder),
        #[cfg(not(target_os = "macos"))]
        ProxyMode::Auto => builder,
        ProxyMode::None => builder.no_proxy(),
        ProxyMode::Manual => {
            let proxy = proxy.clone();
            // A custom proxy also turns off the environment's.
            builder.proxy(reqwest::Proxy::custom(move |url| match proxy.route(url.host_str()) {
                ProxyRoute::Via(via) => Some(via),
                ProxyRoute::Direct | ProxyRoute::System => None,
            }))
        }
    }
}

/// A client for `proxy`.
pub fn build(proxy: &ProxySettings) -> IdeResult<reqwest::Client> {
    build_with_redirect(proxy, reqwest::redirect::Policy::default())
}

/// The backend's TLS configuration: ring with the operating system's trust store.
pub fn tls_config() -> IdeResult<rustls::ClientConfig> {
    use rustls_platform_verifier::BuilderVerifierExt;
    let fail = |e: String| IdeError::internal(format!("TLS client: {e}"));
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| fail(e.to_string()))?
        .with_platform_verifier()
        .map_err(|e| fail(e.to_string()))
        .map(|builder| builder.with_no_client_auth())
}

/// Accepts any server certificate (`verifyHostCertificate: false`); handshake signatures are
/// still checked against the certificate the server sent.
#[derive(Debug)]
struct AnyCertificate(Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(
        &self,
        _end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// [`tls_config`] without the check of the server's certificate.
fn unverified_tls_config() -> IdeResult<rustls::ClientConfig> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    Ok(rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| IdeError::internal(format!("TLS client: {e}")))?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AnyCertificate(provider)))
        .with_no_client_auth())
}

pub fn base_builder(redirect: reqwest::redirect::Policy) -> IdeResult<reqwest::ClientBuilder> {
    base_builder_with(tls_config()?, redirect)
}

fn base_builder_with(
    tls: rustls::ClientConfig,
    redirect: reqwest::redirect::Policy,
) -> IdeResult<reqwest::ClientBuilder> {
    // `localhost` is tried on IPv4 first: local servers (Ollama, dev servers)
    // usually listen there, and on Windows a refused `::1` costs ~2 s before
    // the system resolver's order falls back. Ports come from the URL.
    let loopback = [
        std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, 0)),
        std::net::SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, 0)),
    ];
    Ok(reqwest::Client::builder()
        .tls_backend_preconfigured(tls)
        .redirect(redirect)
        .resolve_to_addrs("localhost", &loopback)
        .connect_timeout(Duration::from_secs(30))
        .user_agent(concat!("OpenIDEA-HttpClient/", env!("CARGO_PKG_VERSION"))))
}

/// A client with an explicit redirect policy, for callers enforcing network grants.
pub fn build_with_redirect(proxy: &ProxySettings, redirect: reqwest::redirect::Policy) -> IdeResult<reqwest::Client> {
    let fail = |e: String| IdeError::internal(format!("HTTP client: {e}"));
    with_proxy(base_builder(redirect)?, proxy).build().map_err(|e| fail(e.to_string()))
}

#[cfg(all(test, target_os = "macos"))]
pub(crate) fn build_with_builder(
    f: impl FnOnce(reqwest::ClientBuilder) -> reqwest::ClientBuilder,
) -> IdeResult<reqwest::Client> {
    let fail = |e: String| IdeError::internal(format!("HTTP client: {e}"));
    f(base_builder(reqwest::redirect::Policy::default())?).build().map_err(|e| fail(e.to_string()))
}

/// A client built for these proxy settings and, in Auto mode, this system proxy.
struct Cached {
    settings: Arc<ProxySettings>,
    system: Option<String>,
    client: reqwest::Client,
}

/// The client for the current proxy settings, rebuilt when they change.
pub fn shared() -> IdeResult<reqwest::Client> {
    static CLIENT: Mutex<Option<Cached>> = Mutex::new(None);
    cached_client(&CLIENT, build, system_proxy)
}

/// The client the HTTP Client executes requests with: redirects off, `exec`
/// follows them by hand — that is what lets a `POST` stay a `POST` on a
/// 301/302 and puts the redirect chain into the response.
pub fn shared_without_redirects() -> IdeResult<reqwest::Client> {
    static CLIENT: Mutex<Option<Cached>> = Mutex::new(None);
    cached_client(&CLIENT, |proxy| build_with_redirect(proxy, reqwest::redirect::Policy::none()), system_proxy)
}

/// [`shared_without_redirects`] for requests whose environment turns the check of the server's
/// certificate off.
pub(crate) fn shared_unverified() -> IdeResult<reqwest::Client> {
    static CLIENT: Mutex<Option<Cached>> = Mutex::new(None);
    let build = |proxy: &ProxySettings| {
        let builder = base_builder_with(unverified_tls_config()?, reqwest::redirect::Policy::none())?;
        with_proxy(builder, proxy).build().map_err(|e| IdeError::internal(format!("HTTP client: {e}")))
    };
    cached_client(&CLIENT, build, system_proxy)
}

/// The client gRPC requests are sent with: HTTP/2 only, without the upgrade a
/// plaintext server would not answer, and offered to a TLS server as `h2`.
/// Without `verify_certificate` the server's certificate goes unchecked.
pub(crate) fn shared_grpc(verify_certificate: bool) -> IdeResult<reqwest::Client> {
    static VERIFIED: Mutex<Option<Cached>> = Mutex::new(None);
    static UNVERIFIED: Mutex<Option<Cached>> = Mutex::new(None);
    let build = |proxy: &ProxySettings| {
        let mut tls = if verify_certificate { tls_config()? } else { unverified_tls_config()? };
        tls.alpn_protocols = vec![b"h2".to_vec()];
        let builder = base_builder_with(tls, reqwest::redirect::Policy::none())?.http2_prior_knowledge();
        with_proxy(builder, proxy).build().map_err(|e| IdeError::internal(format!("HTTP client: {e}")))
    };
    cached_client(if verify_certificate { &VERIFIED } else { &UNVERIFIED }, build, system_proxy)
}

/// A client like [`shared_without_redirects`] or [`shared_unverified`] with its own connection
/// timeout, which reqwest sets per client only.
pub(crate) fn with_connect_timeout(timeout: Duration, verify_certificate: bool) -> IdeResult<reqwest::Client> {
    let tls = if verify_certificate { tls_config()? } else { unverified_tls_config()? };
    let builder = base_builder_with(tls, reqwest::redirect::Policy::none())?.connect_timeout(timeout);
    with_proxy(builder, &ide_core::proxy_settings::proxy())
        .build()
        .map_err(|e| IdeError::internal(format!("HTTP client: {e}")))
}

/// The system proxy (the environment's, then macOS / Windows settings, including
/// any active macOS PAC configuration) as reqwest reads it when a client is built,
/// re-read at most every few seconds. A client in Auto mode keeps the proxy it
/// was built with, so a proxy app or PAC change after launch would otherwise
/// leave downloads on the old route until a restart.
fn system_proxy() -> String {
    static LAST: Mutex<Option<(Instant, String)>> = Mutex::new(None);
    let mut last = LAST.lock();
    if let Some((at, seen)) = last.as_ref()
        && at.elapsed() < Duration::from_secs(3)
    {
        return seen.clone();
    }
    // Credentials are left out of the matcher's `Debug`.
    let base = format!("{:?}", hyper_util::client::proxy::matcher::Matcher::from_system());
    #[cfg(target_os = "macos")]
    let seen = match crate::pac::system_fingerprint() {
        Some(pac) => format!("{base}\n{pac}"),
        None => base,
    };
    #[cfg(not(target_os = "macos"))]
    let seen = base;
    *last = Some((Instant::now(), seen.clone()));
    seen
}

fn cached_client(
    slot: &Mutex<Option<Cached>>,
    build: impl Fn(&ProxySettings) -> IdeResult<reqwest::Client>,
    system: fn() -> String,
) -> IdeResult<reqwest::Client> {
    let proxy = ide_core::proxy_settings::proxy();
    let system = (proxy.mode == ProxyMode::Auto).then(system);
    let mut cached = slot.lock();
    if let Some(c) = cached.as_ref()
        && *c.settings == *proxy
        && c.system == system
    {
        return Ok(c.client.clone());
    }
    let client = build(&proxy)?;
    *cached = Some(Cached { settings: proxy, system, client: client.clone() });
    Ok(client)
}

/// `url`, with `http://` in front unless it starts with a scheme: a `://` later
/// on (`localhost:8080/login?next=http://…`) does not count.
pub(crate) fn with_scheme(url: &str) -> String {
    let has_scheme = url.split_once("://").is_some_and(|(scheme, _)| {
        scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
    });
    if has_scheme { url.to_owned() } else { format!("http://{url}") }
}

/// HTTP Proxy › Check connection: GETs `url` through `proxy` (the settings as
/// edited, not yet applied). Any response but `407` counts as connected.
pub async fn check_connection(proxy: &ProxySettings, url: &str, cancel: &CancellationToken) -> IdeResult<String> {
    if let Some(problem) = proxy.problem() {
        return Err(IdeError::invalid(problem));
    }
    let url = url.trim();
    let url = with_scheme(url);
    let client = build(proxy)?;
    let request = client.get(&url).timeout(Duration::from_secs(30));
    let response = tokio::select! {
        r = request.send() => r.map_err(|e| IdeError::new(ide_core::error::ErrorKind::Io, describe(&e)))?,
        () = cancel.cancelled() => return Err(IdeError::cancelled()),
    };
    let status = response.status();
    if status == reqwest::StatusCode::PROXY_AUTHENTICATION_REQUIRED {
        return Err(IdeError::new(ide_core::error::ErrorKind::PermissionDenied, "Proxy authentication required (407)"));
    }
    Ok(format!("{} {}", status.as_u16(), status.canonical_reason().unwrap_or("")).trim_end().to_owned())
}

/// An error with its causes ("error sending request: … connection refused"), so
/// messages surfaced to the user keep the step that actually failed.
pub fn describe(e: &(dyn std::error::Error + 'static)) -> String {
    let mut msg = e.to_string();
    let mut source = e.source();
    while let Some(s) = source {
        let s_msg = s.to_string();
        if !msg.contains(&s_msg) {
            msg.push_str(": ");
            msg.push_str(&s_msg);
        }
        source = s.source();
    }
    msg
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The updater wraps reqwest in its own error type (`tauri-plugin-updater`'s
    /// `#[error(transparent)]` variant), so `describe` must follow `source` through
    /// any error, not just `reqwest::Error`.
    #[derive(Debug)]
    struct ConnectRefused;
    impl std::fmt::Display for ConnectRefused {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "tcp connect error: connection refused 127.0.0.1:55134")
        }
    }
    impl std::error::Error for ConnectRefused {}

    #[derive(Debug)]
    struct WrappedRequest {
        source: ConnectRefused,
    }
    impl std::fmt::Display for WrappedRequest {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(
                f,
                "error sending request for url (https://cnb.cool/l0ng-ai/openidea/-/releases/latest/download/latest.json)"
            )
        }
    }
    impl std::error::Error for WrappedRequest {
        fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
            Some(&self.source)
        }
    }

    #[test]
    fn describe_keeps_the_causes_behind_a_wrapped_error() {
        let error = WrappedRequest { source: ConnectRefused };
        assert_eq!(
            describe(&error),
            "error sending request for url (https://cnb.cool/l0ng-ai/openidea/-/releases/latest/download/latest.json): \
             tcp connect error: connection refused 127.0.0.1:55134"
        );
    }

    #[test]
    fn describe_of_an_error_without_causes_is_unchanged() {
        assert_eq!(describe(&ConnectRefused), "tcp connect error: connection refused 127.0.0.1:55134");
    }

    #[test]
    fn auto_mode_rebuilds_the_shared_client_when_the_system_proxy_changes() {
        static SYSTEM: Mutex<String> = Mutex::new(String::new());
        static BUILDS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        fn system() -> String {
            SYSTEM.lock().clone()
        }
        let slot = Mutex::new(None);
        let get = || {
            cached_client(
                &slot,
                |proxy| {
                    BUILDS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    build(proxy)
                },
                system,
            )
            .unwrap()
        };
        assert_eq!(ide_core::proxy_settings::proxy().mode, ProxyMode::Auto);
        get();
        get();
        assert_eq!(BUILDS.load(std::sync::atomic::Ordering::SeqCst), 1);
        // A proxy app switches the system proxy on after launch.
        *SYSTEM.lock() = "Matcher { https: 127.0.0.1:7890 }".into();
        get();
        get();
        assert_eq!(BUILDS.load(std::sync::atomic::Ordering::SeqCst), 2);
        // A PAC URL is added, changed, and later removed.
        *SYSTEM.lock() = "Matcher {}\npac:0000000000000001".into();
        get();
        get();
        assert_eq!(BUILDS.load(std::sync::atomic::Ordering::SeqCst), 3);
        *SYSTEM.lock() = "Matcher {}\npac:0000000000000002".into();
        get();
        assert_eq!(BUILDS.load(std::sync::atomic::Ordering::SeqCst), 4);
        *SYSTEM.lock() = "Matcher {}".into();
        get();
        assert_eq!(BUILDS.load(std::sync::atomic::Ordering::SeqCst), 5);
    }
    use ide_core::proxy_settings::ProxyKind;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    /// A one-shot HTTP server on loopback: answers `200` and hands back the request head.
    fn server() -> (u16, std::thread::JoinHandle<String>) {
        server_on("127.0.0.1:0")
    }

    fn server_on(addr: &str) -> (u16, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind(addr).unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
                head.push_str(&line);
            }
            let mut stream = stream;
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").unwrap();
            head
        });
        (port, handle)
    }

    fn manual(port: u16) -> ProxySettings {
        ProxySettings { mode: ProxyMode::Manual, host: "127.0.0.1".into(), port, ..Default::default() }
    }

    async fn get(proxy: &ProxySettings, url: &str) -> IdeResult<String> {
        check_connection(proxy, url, &CancellationToken::new()).await
    }

    /// `localhost` reaches a server on either loopback address.
    #[tokio::test]
    async fn localhost_reaches_ipv4_and_ipv6_servers() {
        let direct = ProxySettings::default();
        let (port, v4) = server();
        assert_eq!(get(&direct, &format!("http://localhost:{port}/")).await.unwrap(), "200 OK");
        v4.join().unwrap();
        // Hosts without IPv6 loopback skip this half.
        if TcpListener::bind("[::1]:0").is_ok() {
            let (port, v6) = server_on("[::1]:0");
            assert_eq!(get(&direct, &format!("http://localhost:{port}/")).await.unwrap(), "200 OK");
            v6.join().unwrap();
        }
    }

    #[tokio::test]
    async fn builds_for_every_mode() {
        for mode in [ProxyMode::None, ProxyMode::Auto, ProxyMode::Manual] {
            for kind in [ProxyKind::Http, ProxyKind::Socks] {
                let p = ProxySettings { mode, kind, host: "proxy".into(), port: 3128, ..Default::default() };
                assert!(build(&p).is_ok(), "{mode:?} {kind:?}");
            }
        }
    }

    #[tokio::test]
    async fn manual_proxy_receives_the_request_with_credentials() {
        let (port, proxy_server) = server();
        let proxy = ProxySettings { authenticate: true, login: "me".into(), password: "s3cret".into(), ..manual(port) };
        assert_eq!(get(&proxy, "http://example.invalid/ping").await.unwrap(), "200 OK");
        let head = proxy_server.join().unwrap();
        assert!(head.starts_with("GET http://example.invalid/ping HTTP/1.1"), "{head}");
        // base64("me:s3cret")
        assert!(head.to_ascii_lowercase().contains("proxy-authorization: basic bwu6cznjcmv0"), "{head}");
    }

    #[tokio::test]
    async fn manual_proxy_without_authentication_sends_no_credentials() {
        let (port, proxy_server) = server();
        let proxy = ProxySettings { login: "me".into(), password: "x".into(), ..manual(port) };
        get(&proxy, "http://example.invalid/").await.unwrap();
        assert!(!proxy_server.join().unwrap().to_ascii_lowercase().contains("proxy-authorization"));
    }

    #[tokio::test]
    async fn no_proxy_hosts_and_no_proxy_mode_connect_directly() {
        // Nothing listens on the proxy port: a request through it would fail.
        let dead = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let (port, target) = server();
        let listed = ProxySettings { no_proxy: "example.com, 127.0.*".into(), ..manual(dead) };
        assert!(listed.bypasses("127.0.0.1"));
        get(&listed, &format!("http://127.0.0.1:{port}/direct")).await.unwrap();
        assert!(target.join().unwrap().starts_with("GET /direct HTTP/1.1"));

        let (port, target) = server();
        let none = ProxySettings { mode: ProxyMode::None, ..manual(dead) };
        get(&none, &format!("http://127.0.0.1:{port}/none")).await.unwrap();
        assert!(target.join().unwrap().starts_with("GET /none HTTP/1.1"));
    }

    #[tokio::test]
    async fn check_reports_errors() {
        let dead = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let e = get(&manual(dead), "http://example.invalid/").await.unwrap_err();
        assert!(!e.message.is_empty());
        let e = get(&manual(0), "http://example.invalid/").await.unwrap_err();
        assert!(e.message.contains("port"), "{}", e.message);
    }
}
