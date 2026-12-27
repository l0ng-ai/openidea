//! The HTTP or SOCKS5 proxy an SSH connection goes through.

use base64::Engine as _;
use ide_core::proxy_settings::ProxyKind;
use ide_core::remote_settings::{SshProxy, SshProxyKind};
use ide_core::{IdeError, IdeResult, error::ErrorKind};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// Longest reply head read from an HTTP proxy.
const MAX_HEAD: usize = 16 * 1024;

#[derive(Clone, PartialEq, Eq)]
pub struct Proxy {
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
    /// Empty: the proxy is used without a login.
    pub login: String,
    pub password: Option<String>,
}

impl std::fmt::Debug for Proxy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Proxy")
            .field("kind", &self.kind)
            .field("host", &self.host)
            .field("port", &self.port)
            .field("login", &self.login)
            .field("password", &self.password.as_ref().map(|_| "***"))
            .finish()
    }
}

impl Proxy {
    /// The proxy of a configuration (its password is looked up separately); `None` for a direct connection.
    pub fn from_settings(settings: &SshProxy) -> Option<Self> {
        let kind = match settings.kind {
            SshProxyKind::None => return None,
            SshProxyKind::Http => ProxyKind::Http,
            SshProxyKind::Socks => ProxyKind::Socks,
        };
        Some(Self {
            kind,
            host: settings.host.trim().to_owned(),
            port: settings.port.unwrap_or_else(|| kind.default_port()),
            login: settings.login.trim().to_owned(),
            password: None,
        })
    }

    fn address(&self) -> String {
        authority(&self.host, self.port)
    }

    /// `login@host:port`, for the password prompt.
    pub(crate) fn label(&self) -> String {
        format!("{}@{}", self.login, self.address())
    }

    fn failed(&self, what: impl std::fmt::Display) -> IdeError {
        IdeError::new(ErrorKind::Io, format!("proxy {}: {what}", self.address()))
    }

    fn login_refused(&self) -> IdeError {
        let what = if self.login.is_empty() { "a login is required" } else { "the login or password was rejected" };
        IdeError::new(ErrorKind::PermissionDenied, format!("proxy {}: {what}", self.address()))
    }

    pub(crate) fn is_login_refused(&self, e: &IdeError) -> bool {
        e.kind == ErrorKind::PermissionDenied && e.message == self.login_refused().message
    }

    /// A connection to `host:port` made by the proxy, which also resolves the name.
    pub(crate) async fn connect(&self, host: &str, port: u16) -> IdeResult<TcpStream> {
        if self.host.is_empty() {
            return Err(IdeError::invalid("The SSH configuration's proxy has no host name"));
        }
        let mut stream = TcpStream::connect((self.host.trim_matches(['[', ']']), self.port))
            .await
            .map_err(|e| self.failed(format_args!("cannot connect: {e}")))?;
        let _ = stream.set_nodelay(true);
        match self.kind {
            ProxyKind::Http => self.http(&mut stream, host, port).await?,
            ProxyKind::Socks => self.socks5(&mut stream, host, port).await?,
        }
        Ok(stream)
    }

    async fn http(&self, stream: &mut TcpStream, host: &str, port: u16) -> IdeResult<()> {
        let target = authority(host, port);
        let auth = if self.login.is_empty() {
            String::new()
        } else {
            let login = format!("{}:{}", self.login, self.password.as_deref().unwrap_or_default());
            let login = base64::engine::general_purpose::STANDARD.encode(login);
            format!("Proxy-Authorization: Basic {login}\r\n")
        };
        let request = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n{auth}\r\n");
        stream.write_all(request.as_bytes()).await.map_err(|e| self.failed(e))?;
        // Byte by byte: the SSH server may already have sent its banner after the head.
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            if head.len() == MAX_HEAD {
                return Err(self.failed("unexpected reply"));
            }
            head.push(stream.read_u8().await.map_err(|_| self.failed("it closed the connection"))?);
        }
        let head = String::from_utf8_lossy(&head);
        let status = head.lines().next().unwrap_or_default();
        match status.split_whitespace().nth(1) {
            Some(code) if code.len() == 3 && code.starts_with('2') => Ok(()),
            Some("407") => Err(self.login_refused()),
            _ => Err(self.failed(format_args!("cannot reach {target}: {status}"))),
        }
    }

    /// RFC 1928, with RFC 1929 user name / password authentication.
    async fn socks5(&self, stream: &mut TcpStream, host: &str, port: u16) -> IdeResult<()> {
        const NO_AUTH: u8 = 0;
        const PASSWORD: u8 = 2;
        let closed = |_| self.failed("it closed the connection");
        let methods: &[u8] = if self.login.is_empty() { &[NO_AUTH] } else { &[NO_AUTH, PASSWORD] };
        let mut hello = vec![5, methods.len() as u8];
        hello.extend_from_slice(methods);
        stream.write_all(&hello).await.map_err(closed)?;
        let mut reply = [0u8; 2];
        stream.read_exact(&mut reply).await.map_err(closed)?;
        match reply {
            [5, NO_AUTH] => {}
            [5, PASSWORD] if !self.login.is_empty() => {
                let mut request = vec![1];
                for text in [&self.login, self.password.as_deref().unwrap_or_default()] {
                    let len = u8::try_from(text.len()).map_err(|_| self.failed("the login or password is too long"))?;
                    request.push(len);
                    request.extend_from_slice(text.as_bytes());
                }
                stream.write_all(&request).await.map_err(closed)?;
                stream.read_exact(&mut reply).await.map_err(closed)?;
                if reply[1] != 0 {
                    return Err(self.login_refused());
                }
            }
            [5, _] => return Err(self.login_refused()),
            _ => return Err(self.failed("it is not a SOCKS5 proxy")),
        }

        let mut request = vec![5, 1, 0];
        match host.trim_matches(['[', ']']).parse::<std::net::IpAddr>() {
            Ok(std::net::IpAddr::V4(ip)) => {
                request.push(1);
                request.extend_from_slice(&ip.octets());
            }
            Ok(std::net::IpAddr::V6(ip)) => {
                request.push(4);
                request.extend_from_slice(&ip.octets());
            }
            Err(_) => {
                let len = u8::try_from(host.len()).map_err(|_| self.failed("the host name is too long"))?;
                request.extend_from_slice(&[3, len]);
                request.extend_from_slice(host.as_bytes());
            }
        }
        request.extend_from_slice(&port.to_be_bytes());
        stream.write_all(&request).await.map_err(closed)?;

        let mut head = [0u8; 4];
        stream.read_exact(&mut head).await.map_err(closed)?;
        if head[1] != 0 {
            let why = match head[1] {
                2 => "not allowed by its rules",
                3 => "network unreachable",
                4 => "host unreachable",
                5 => "connection refused",
                6 => "timed out",
                _ => "it could not connect",
            };
            return Err(self.failed(format_args!("cannot reach {}: {why}", authority(host, port))));
        }
        let address = match head[3] {
            1 => 4,
            4 => 16,
            3 => usize::from(stream.read_u8().await.map_err(closed)?),
            _ => return Err(self.failed("unexpected reply")),
        };
        stream.read_exact(&mut vec![0u8; address + 2]).await.map_err(closed)?;
        Ok(())
    }
}

/// `host:port`, an IPv6 address in brackets.
fn authority(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') { format!("[{host}]:{port}") } else { format!("{host}:{port}") }
}
