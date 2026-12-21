//! Redis RESP connections and non-SQL key operations.

use crate::conn::Setup;
use crate::source::{DataSource, DbSslMode};
use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use redis::IntoConnectionInfo;
use redis::{RedisResult, aio::MultiplexedConnection};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::net::SocketAddr;
use std::path::PathBuf;

mod console;
mod keys;
pub use console::RedisReply;
pub use keys::*;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const DEFAULT_PAGE: u32 = 100;
const MAX_PAGE: u32 = 500;
const MAX_STRING_BYTES: usize = 1024 * 1024;

pub struct RedisPool {
    connection: MultiplexedConnection,
    closed: AtomicBool,
    timeout: Duration,
    read_only: bool,
}

impl RedisPool {
    pub(crate) async fn connect(source: &DataSource, password: Option<&str>, setup: &Setup) -> IdeResult<Self> {
        let timeout = setup.connect_timeout.unwrap_or(Duration::from_secs(30));
        // The manager already resolved URL credentials, database selection and the route.
        // Resolving again here would replace the forwarded port with the URL port.
        let (info, tls) = connection_info(source, password)?;
        let tunnel = source.ssh.as_ref().is_some_and(|ssh| ssh.enabled) || source.external_tunnel.is_some();
        if source.ssl != DbSslMode::Disable {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let client =
            if let Some(certs) = tls { redis::Client::build_with_tls(info, certs) } else { redis::Client::open(info) }
                .map_err(redis_error)?;
        let mut async_config = redis::AsyncConnectionConfig::new()
            .set_connection_timeout(Some(timeout))
            .set_response_timeout(Some(timeout));
        if tunnel {
            async_config = async_config.set_dns_resolver(TunnelResolver {
                port: source.port.ok_or_else(|| IdeError::invalid("missing Redis tunnel port"))?,
            });
        }

        let connection =
            tokio::time::timeout(timeout, client.get_multiplexed_async_connection_with_config(&async_config))
                .await
                .map_err(|_| IdeError::new(ErrorKind::TimedOut, "timed out connecting to Redis"))?
                .map_err(redis_error)?;
        let pool = Self { connection, closed: AtomicBool::new(false), timeout, read_only: source.read_only };
        pool.ping_with_cancel(&CancellationToken::new()).await?;
        Ok(pool)
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Relaxed)
    }
    pub fn close(&self) {
        self.closed.store(true, Ordering::Relaxed);
    }

    async fn run<T>(
        &self,
        cancel: &CancellationToken,
        future: impl std::future::Future<Output = RedisResult<T>>,
    ) -> IdeResult<T> {
        if self.is_closed() {
            return Err(IdeError::new(ErrorKind::Io, "Redis connection is closed"));
        }
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(IdeError::cancelled()),
            result = tokio::time::timeout(self.timeout, future) => result
                .map_err(|_| IdeError::new(ErrorKind::TimedOut, "Redis command timed out"))?
                .map_err(|error| {
                    // Retire the broken socket. Never retry an ambiguous write.
                    if error.is_connection_dropped() { self.close(); }
                    redis_error(error)
                }),
        }
    }

    async fn ping_with_cancel(&self, cancel: &CancellationToken) -> IdeResult<()> {
        self.execute::<String>(cancel, &redis::cmd("PING")).await.map(|_| ())
    }

    pub async fn ping(&self) -> IdeResult<()> {
        self.ping_with_cancel(&CancellationToken::new()).await
    }

    pub(crate) async fn version(&self, cancel: &CancellationToken) -> IdeResult<String> {
        let info: String = match self.execute(cancel, redis::cmd("INFO").arg("server")).await {
            // ACLs may permit PING and key access but deny server metadata.
            Err(e) if e.kind == ErrorKind::PermissionDenied => return Ok("Redis".into()),
            result => result?,
        };
        Ok(info
            .lines()
            .find_map(|line| line.strip_prefix("redis_version:"))
            .map_or_else(|| "Redis".into(), |v| format!("Redis {v}")))
    }

    fn ensure_writable(&self) -> IdeResult<()> {
        if self.read_only {
            Err(IdeError::new(ErrorKind::PermissionDenied, "Redis data source is read-only"))
        } else {
            Ok(())
        }
    }

    async fn execute<T: redis::FromRedisValue>(&self, cancel: &CancellationToken, cmd: &redis::Cmd) -> IdeResult<T> {
        let mut conn = self.connection.clone();
        self.run(cancel, async move { cmd.query_async(&mut conn).await }).await
    }
}

struct TunnelResolver {
    port: u16,
}

impl redis::io::AsyncDNSResolver for TunnelResolver {
    fn resolve<'a, 'b: 'a>(
        &'a self,
        _host: &'b str,
        _port: u16,
    ) -> redis::RedisFuture<'a, Box<dyn Iterator<Item = SocketAddr> + Send + 'a>> {
        let addr = SocketAddr::from(([127, 0, 0, 1], self.port));
        Box::pin(async move { Ok(Box::new(std::iter::once(addr)) as Box<dyn Iterator<Item = SocketAddr> + Send>) })
    }
}

fn read_tls_file(path: &str, label: &str) -> IdeResult<Option<Vec<u8>>> {
    let path = path.trim();
    if path.is_empty() {
        return Ok(None);
    }
    let expanded: PathBuf = ide_ssh::expand(path);
    std::fs::read(&expanded)
        .map(Some)
        .map_err(|e| IdeError::new(ErrorKind::Io, format!("cannot read Redis {label} {}: {e}", expanded.display())))
}

fn connection_info(
    source: &DataSource,
    password: Option<&str>,
) -> IdeResult<(redis::ConnectionInfo, Option<redis::TlsCertificates>)> {
    let settings = source
        .properties
        .iter()
        .rev()
        .find(|p| p.name.trim().eq_ignore_ascii_case("protocol"))
        .map(|p| p.value.trim())
        .unwrap_or_default();
    let username = &source.user;
    let database = match source.database.trim() {
        "" => 0,
        db => db.parse::<u32>().map_err(|_| IdeError::invalid("Redis database must be a non-negative integer"))?,
    };
    let mut redis_settings = redis::RedisConnectionInfo::default().set_db(database.into());
    if !username.is_empty() {
        redis_settings = redis_settings.set_username(username);
    }
    if let Some(password) = password {
        redis_settings = redis_settings.set_password(password);
    }
    if matches!(settings.to_ascii_lowercase().as_str(), "3" | "resp3") {
        redis_settings = redis_settings.set_protocol(redis::ProtocolVersion::RESP3);
    } else if !settings.is_empty() && !matches!(settings.to_ascii_lowercase().as_str(), "2" | "resp2") {
        return Err(IdeError::invalid("Redis protocol must be RESP2 or RESP3"));
    }

    let (host, port) = crate::tunnel_target(source);
    let host = host.strip_prefix('[').and_then(|v| v.strip_suffix(']')).unwrap_or(host).to_owned();
    // Never retry credentials over plaintext on a failed TLS handshake.
    let addr = if source.ssl == DbSslMode::Disable {
        redis::ConnectionAddr::Tcp(host, port)
    } else {
        redis::ConnectionAddr::TcpTls { host, port, insecure: false, tls_params: None }
    };
    let info = addr.into_connection_info().map_err(redis_error)?.set_redis_settings(redis_settings);
    if source.ssl == DbSslMode::Disable {
        return Ok((info, None));
    }
    let ca = read_tls_file(&source.ssl_ca_file, "CA certificate")?;
    let cert = read_tls_file(&source.ssl_cert_file, "client certificate")?;
    let key = read_tls_file(&source.ssl_key_file, "client key")?;
    let certs = match (ca, cert, key) {
        (None, None, None) => None,
        (ca, Some(client_cert), Some(client_key)) => Some(redis::TlsCertificates {
            client_tls: Some(redis::ClientTlsConfig { client_cert, client_key }),
            root_cert: ca,
        }),
        (Some(root_cert), None, None) => Some(redis::TlsCertificates { client_tls: None, root_cert: Some(root_cert) }),
        _ => return Err(IdeError::invalid("Redis TLS client certificate and key must be supplied together")),
    };
    Ok((info, certs))
}

fn redis_error(error: redis::RedisError) -> IdeError {
    use redis::ErrorKind as RedisKind;
    let kind = match error.kind() {
        _ if matches!(error.code(), Some("NOPERM" | "WRONGPASS" | "NOAUTH")) => ErrorKind::PermissionDenied,
        RedisKind::AuthenticationFailed => ErrorKind::PermissionDenied,
        RedisKind::Io => ErrorKind::Io,
        RedisKind::UnexpectedReturnType | RedisKind::InvalidClientConfig | RedisKind::Client => ErrorKind::InvalidInput,
        _ => ErrorKind::Protocol,
    };
    IdeError::new(kind, error.to_string())
}

impl crate::DbManager {
    async fn redis_connection(&self, id: &str, cancel: &CancellationToken) -> IdeResult<crate::route::Connection> {
        if self.source(id)?.driver != crate::DbDriver::Redis {
            return Err(IdeError::invalid("This data source is not Redis"));
        }
        self.connection_cancellable(id, cancel).await
    }
}

impl crate::route::Connection {
    fn redis(&self) -> IdeResult<&RedisPool> {
        match self.pool.as_ref() {
            crate::Pool::Redis(pool) => Ok(pool),
            _ => Err(IdeError::invalid("This data source is not Redis")),
        }
    }
}

#[cfg(test)]
mod tests;
