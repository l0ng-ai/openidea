//! System DNS resolver for iOS.
//!
//! `n0-dns-resolver` reads Apple system DNS via `SystemConfiguration`'s dynamic store
//! (`State:/Network/Global/DNS`), which is `API_UNAVAILABLE(ios)`, so iroh on iOS misses the
//! active Wi-Fi/VPN/cellular DNS configuration and bypasses OS resolution.
//!
//! On iOS:
//! - `A` / `AAAA` lookups go through Apple's native OS resolver (`getaddrinfo` via
//!   `tokio::net::lookup_host`), which respects Wi-Fi, cellular NAT64/DNS64, split-horizon
//!   VPNs, and system DoH/DoT profiles, and avoids raw-UDP EDNS(0) quirks in local VPN DNS
//!   proxies that reply `NOERROR`/`NODATA` to EDNS(0) queries. If the OS resolver fails or
//!   returns no addresses at all, ordinary-mode lookups escalate to iroh's public DNS/DoH
//!   fallback resolver. Explicit relay policies disable that fallback.
//! - `TXT` lookups (used by iroh's pkarr DNS discovery, which `getaddrinfo` cannot query) try
//!   the live `libresolv` nameservers (`res_9_ninit` / `res_9_getservers`) first, and escalate
//!   to iroh's public DNS/DoH fallback resolver on error or `NODATA` (empty answer),
//!   only when the selected relay policy permits it.

use futures::future::BoxFuture;
use iroh::dns::{BoxIter, DnsError, DnsResolver, FallbackMode, NameserverConfig, Resolver, TxtRecordData};
use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

const DARWIN_AF_INET: u8 = 2;
const DARWIN_AF_INET6: u8 = 30;
const DEFAULT_DNS_PORT: u16 = 53;

/// Bound passed to inner `DnsResolver` calls; the outer `iroh::dns::DnsResolver` enforces the
/// caller's actual per-lookup deadline and cancels on `reset()`.
const INNER_LOOKUP_TIMEOUT: Duration = Duration::from_secs(30);

type ServerSource = Arc<dyn Fn() -> Vec<SocketAddr> + Send + Sync>;
type HostLookup = Arc<dyn Fn(String) -> BoxFuture<'static, std::io::Result<Vec<IpAddr>>> + Send + Sync>;

#[cfg(any(target_os = "ios", test))]
fn os_host_lookup(host: String) -> BoxFuture<'static, std::io::Result<Vec<IpAddr>>> {
    Box::pin(async move {
        let addrs = tokio::net::lookup_host((host.as_str(), 0)).await?;
        Ok(addrs.map(|sa| sa.ip()).collect())
    })
}

fn parse_ip_literal(host: &str) -> Option<IpAddr> {
    let unbracketed = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(host);
    unbracketed.parse().ok()
}

struct SystemDnsResolver {
    lookup_host: HostLookup,
    read_servers: ServerSource,
    tls_config: rustls::ClientConfig,
    fallback_servers: Option<Vec<SocketAddr>>,
    allow_fallback: bool,
    system_inner: OnceLock<Option<DnsResolver>>,
    fallback_inner: OnceLock<DnsResolver>,
}

impl fmt::Debug for SystemDnsResolver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SystemDnsResolver").finish_non_exhaustive()
    }
}

impl SystemDnsResolver {
    fn new(
        lookup_host: HostLookup,
        read_servers: ServerSource,
        tls_config: rustls::ClientConfig,
        fallback_servers: Option<Vec<SocketAddr>>,
        allow_fallback: bool,
    ) -> Self {
        Self {
            lookup_host,
            read_servers,
            tls_config,
            fallback_servers,
            allow_fallback,
            system_inner: OnceLock::new(),
            fallback_inner: OnceLock::new(),
        }
    }

    fn system_resolver(&self) -> Option<&DnsResolver> {
        self.system_inner
            .get_or_init(|| {
                let servers = (self.read_servers)();
                if servers.is_empty() {
                    return None;
                }
                let configs = servers.into_iter().map(|addr| NameserverConfig::udp(addr.ip()).with_port(addr.port()));
                Some(
                    DnsResolver::builder()
                        .add_nameserver_configs(configs)
                        .with_fallback_mode(FallbackMode::Never)
                        .tls_client_config(self.tls_config.clone())
                        .build(),
                )
            })
            .as_ref()
    }

    fn fallback_resolver(&self) -> &DnsResolver {
        self.fallback_inner.get_or_init(|| {
            let mut builder = DnsResolver::builder().tls_client_config(self.tls_config.clone());
            if let Some(servers) = &self.fallback_servers {
                let configs = servers.iter().map(|addr| NameserverConfig::udp(addr.ip()).with_port(addr.port()));
                builder = builder.add_nameserver_configs(configs).with_fallback_mode(FallbackMode::Never);
            } else {
                // No primary nameservers configured: `FallbackMode::Deferred` promotes iroh's
                // built-in public UDP + DoH fallback tier into the effective resolver.
                builder = builder.with_fallback_mode(FallbackMode::Deferred);
            }
            builder.build()
        })
    }
}

impl Resolver for SystemDnsResolver {
    fn lookup_ipv4(&self, host: String) -> BoxFuture<'static, Result<BoxIter<Ipv4Addr>, DnsError>> {
        if let Some(ip) = parse_ip_literal(&host) {
            let addrs: Vec<Ipv4Addr> = match ip {
                IpAddr::V4(v4) => vec![v4],
                IpAddr::V6(_) => Vec::new(),
            };
            return Box::pin(async move {
                let iter: BoxIter<Ipv4Addr> = Box::new(addrs.into_iter());
                Ok(iter)
            });
        }
        let lookup_host = self.lookup_host.clone();
        let fallback = self.allow_fallback.then(|| self.fallback_resolver().clone());
        Box::pin(async move {
            if let Ok(ips) = (lookup_host)(host.clone()).await
                && !ips.is_empty()
            {
                let v4s: Vec<Ipv4Addr> = ips
                    .into_iter()
                    .filter_map(|ip| match ip {
                        IpAddr::V4(v4) => Some(v4),
                        IpAddr::V6(_) => None,
                    })
                    .collect();
                let iter: BoxIter<Ipv4Addr> = Box::new(v4s.into_iter());
                return Ok(iter);
            }
            let Some(fallback) = fallback else {
                return Ok(Box::new(std::iter::empty()) as BoxIter<Ipv4Addr>);
            };
            let addrs: Vec<Ipv4Addr> = fallback
                .lookup_ipv4(host, INNER_LOOKUP_TIMEOUT)
                .await?
                .filter_map(|ip| match ip {
                    IpAddr::V4(v4) => Some(v4),
                    IpAddr::V6(_) => None,
                })
                .collect();
            let iter: BoxIter<Ipv4Addr> = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }

    fn lookup_ipv6(&self, host: String) -> BoxFuture<'static, Result<BoxIter<Ipv6Addr>, DnsError>> {
        if let Some(ip) = parse_ip_literal(&host) {
            let addrs: Vec<Ipv6Addr> = match ip {
                IpAddr::V6(v6) => vec![v6],
                IpAddr::V4(_) => Vec::new(),
            };
            return Box::pin(async move {
                let iter: BoxIter<Ipv6Addr> = Box::new(addrs.into_iter());
                Ok(iter)
            });
        }
        let lookup_host = self.lookup_host.clone();
        let fallback = self.allow_fallback.then(|| self.fallback_resolver().clone());
        Box::pin(async move {
            if let Ok(ips) = (lookup_host)(host.clone()).await
                && !ips.is_empty()
            {
                let v6s: Vec<Ipv6Addr> = ips
                    .into_iter()
                    .filter_map(|ip| match ip {
                        IpAddr::V6(v6) => Some(v6),
                        IpAddr::V4(_) => None,
                    })
                    .collect();
                let iter: BoxIter<Ipv6Addr> = Box::new(v6s.into_iter());
                return Ok(iter);
            }
            let Some(fallback) = fallback else {
                return Ok(Box::new(std::iter::empty()) as BoxIter<Ipv6Addr>);
            };
            let addrs: Vec<Ipv6Addr> = fallback
                .lookup_ipv6(host, INNER_LOOKUP_TIMEOUT)
                .await?
                .filter_map(|ip| match ip {
                    IpAddr::V6(v6) => Some(v6),
                    IpAddr::V4(_) => None,
                })
                .collect();
            let iter: BoxIter<Ipv6Addr> = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }

    fn lookup_txt(&self, host: String) -> BoxFuture<'static, Result<BoxIter<TxtRecordData>, DnsError>> {
        let system = self.system_resolver().cloned();
        let fallback = self.allow_fallback.then(|| self.fallback_resolver().clone());
        Box::pin(async move {
            if let Some(system) = system
                && let Ok(records) = system.lookup_txt(host.clone(), INNER_LOOKUP_TIMEOUT).await
            {
                let records: Vec<TxtRecordData> = records.collect();
                if !records.is_empty() {
                    let iter: BoxIter<TxtRecordData> = Box::new(records.into_iter());
                    return Ok(iter);
                }
            }
            let Some(fallback) = fallback else {
                return Ok(Box::new(std::iter::empty()) as BoxIter<TxtRecordData>);
            };
            let records: Vec<TxtRecordData> = fallback.lookup_txt(host, INNER_LOOKUP_TIMEOUT).await?.collect();
            let iter: BoxIter<TxtRecordData> = Box::new(records.into_iter());
            Ok(iter)
        })
    }

    fn clear_cache(&self) {
        if let Some(Some(resolver)) = self.system_inner.get() {
            resolver.clear_cache();
        }
        if let Some(resolver) = self.fallback_inner.get() {
            resolver.clear_cache();
        }
    }

    fn reset(&self) -> Box<dyn Resolver> {
        Box::new(Self::new(
            self.lookup_host.clone(),
            self.read_servers.clone(),
            self.tls_config.clone(),
            self.fallback_servers.clone(),
            self.allow_fallback,
        ))
    }
}

/// Parses a BSD/Darwin `union res_sockaddr_union` entry returned by `res_9_getservers`.
fn parse_res_sockaddr(raw: &[u8; 128]) -> Option<SocketAddr> {
    let len = raw[0];
    let family = raw[1];
    let port = match u16::from_be_bytes([raw[2], raw[3]]) {
        0 => DEFAULT_DNS_PORT,
        port => port,
    };
    match family {
        DARWIN_AF_INET if len >= 8 => {
            let ip = Ipv4Addr::from([raw[4], raw[5], raw[6], raw[7]]);
            (!ip.is_unspecified()).then_some(SocketAddr::new(IpAddr::V4(ip), port))
        }
        DARWIN_AF_INET6 if len >= 24 => {
            let mut octets = [0u8; 16];
            octets.copy_from_slice(&raw[8..24]);
            let ip = Ipv6Addr::from(octets);
            (!ip.is_unspecified()).then_some(SocketAddr::new(IpAddr::V6(ip), port))
        }
        _ => None,
    }
}

#[cfg(target_os = "ios")]
mod ios {
    use super::{SocketAddr, parse_res_sockaddr};
    use std::ffi::c_int;

    /// `struct __res_state` from iOS `<resolv.h>` (`<= 552` bytes, `<= 8`-byte aligned).
    #[repr(C, align(8))]
    struct ResState([u8; 552]);

    /// `union res_sockaddr_union` from iOS `<resolv.h>` (128 bytes).
    #[repr(C, align(8))]
    #[derive(Clone, Copy)]
    struct ResSockaddrUnion([u8; 128]);

    /// `MAXNS` from iOS `<resolv.h>`.
    const MAXNS: usize = 3;

    #[link(name = "resolv")]
    unsafe extern "C" {
        fn res_9_ninit(state: *mut ResState) -> c_int;
        fn res_9_getservers(state: *mut ResState, set: *mut ResSockaddrUnion, cnt: c_int) -> c_int;
        fn res_9_ndestroy(state: *mut ResState);
    }

    pub(super) fn system_dns_servers() -> Vec<SocketAddr> {
        let mut state = ResState([0; 552]);
        let mut servers = [ResSockaddrUnion([0; 128]); MAXNS];
        // SAFETY: `state` is zeroed with at least the size and alignment of `struct __res_state`,
        // `servers` holds `MAXNS` unions matching the passed count, and `res_9_ndestroy` runs only
        // after a successful `res_9_ninit`.
        let count = unsafe {
            if res_9_ninit(&mut state) != 0 {
                return Vec::new();
            }
            let count = res_9_getservers(&mut state, servers.as_mut_ptr(), MAXNS as c_int);
            res_9_ndestroy(&mut state);
            count
        };
        let count = usize::try_from(count).unwrap_or(0).min(MAXNS);
        servers[..count].iter().filter_map(|entry| parse_res_sockaddr(&entry.0)).collect()
    }
}

/// Builds an iroh `DnsResolver` for iOS that uses Apple's native OS resolver (`getaddrinfo`)
/// for `A`/`AAAA` lookups, `libresolv`'s live nameservers for `TXT` lookups, and escalates to
/// iroh's default public DNS/DoH resolvers on error or `NODATA`.
#[cfg(target_os = "ios")]
pub(crate) fn ios_resolver(allow_fallback: bool) -> Option<DnsResolver> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls_config = iroh::tls::CaTlsConfig::default().client_config(provider).ok()?;
    Some(DnsResolver::custom(SystemDnsResolver::new(
        Arc::new(os_host_lookup),
        Arc::new(ios::system_dns_servers),
        tls_config,
        None,
        allow_fallback,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::UdpSocket;

    #[derive(Clone)]
    enum MockReply {
        Ipv4(Ipv4Addr),
        Txt(&'static str),
        NoData,
    }

    #[test]
    fn parse_res_sockaddr_handles_ipv4_ipv6_ports_and_rejects_invalid() {
        let mut v4 = [0u8; 128];
        v4[0] = 16;
        v4[1] = DARWIN_AF_INET;
        v4[4..8].copy_from_slice(&[192, 168, 1, 254]);
        assert_eq!(parse_res_sockaddr(&v4), Some("192.168.1.254:53".parse().unwrap()));

        v4[2..4].copy_from_slice(&5353u16.to_be_bytes());
        assert_eq!(parse_res_sockaddr(&v4), Some("192.168.1.254:5353".parse().unwrap()));

        let mut v6 = [0u8; 128];
        v6[0] = 28;
        v6[1] = DARWIN_AF_INET6;
        v6[2..4].copy_from_slice(&53u16.to_be_bytes());
        let addr6: Ipv6Addr = "2001:4860:4860::8888".parse().unwrap();
        v6[8..24].copy_from_slice(&addr6.octets());
        assert_eq!(parse_res_sockaddr(&v6), Some(SocketAddr::new(IpAddr::V6(addr6), 53)));

        let mut unspec = [0u8; 128];
        unspec[0] = 16;
        unspec[1] = DARWIN_AF_INET;
        assert_eq!(parse_res_sockaddr(&unspec), None);

        let mut short = v4;
        short[0] = 4;
        assert_eq!(parse_res_sockaddr(&short), None);

        let mut unknown = v4;
        unknown[1] = 99;
        assert_eq!(parse_res_sockaddr(&unknown), None);
    }

    async fn spawn_mock_dns(reply: MockReply) -> (SocketAddr, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
        let sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let addr = sock.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let server_hits = hits.clone();
        let handle = tokio::spawn(async move {
            let mut buf = [0u8; 512];
            while let Ok((len, peer)) = sock.recv_from(&mut buf).await {
                if len < 12 {
                    continue;
                }
                server_hits.fetch_add(1, Ordering::Relaxed);
                let mut pos = 12;
                while pos < len && buf[pos] != 0 {
                    pos += usize::from(buf[pos]) + 1;
                }
                let q_end = pos + 5;
                if q_end > len {
                    continue;
                }
                let mut resp = Vec::with_capacity(q_end + 64);
                resp.extend_from_slice(&buf[0..2]); // Transaction ID
                resp.extend_from_slice(&[0x81, 0x80]); // Standard response, NOERROR
                resp.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT = 1
                let ancount: u16 = match reply {
                    MockReply::NoData => 0,
                    MockReply::Ipv4(_) | MockReply::Txt(_) => 1,
                };
                resp.extend_from_slice(&ancount.to_be_bytes());
                resp.extend_from_slice(&0u16.to_be_bytes()); // NSCOUNT = 0
                resp.extend_from_slice(&0u16.to_be_bytes()); // ARCOUNT = 0
                resp.extend_from_slice(&buf[12..q_end]); // Echo question
                match reply {
                    MockReply::NoData => {}
                    MockReply::Ipv4(ip) => {
                        resp.extend_from_slice(&[0xc0, 0x0c]);
                        resp.extend_from_slice(&1u16.to_be_bytes()); // TYPE A
                        resp.extend_from_slice(&1u16.to_be_bytes()); // CLASS IN
                        resp.extend_from_slice(&60u32.to_be_bytes()); // TTL
                        resp.extend_from_slice(&4u16.to_be_bytes());
                        resp.extend_from_slice(&ip.octets());
                    }
                    MockReply::Txt(text) => {
                        let bytes = text.as_bytes();
                        assert!(bytes.len() <= u8::MAX as usize);
                        resp.extend_from_slice(&[0xc0, 0x0c]);
                        resp.extend_from_slice(&16u16.to_be_bytes()); // TYPE TXT
                        resp.extend_from_slice(&1u16.to_be_bytes()); // CLASS IN
                        resp.extend_from_slice(&60u32.to_be_bytes()); // TTL
                        resp.extend_from_slice(&((bytes.len() + 1) as u16).to_be_bytes());
                        resp.push(bytes.len() as u8);
                        resp.extend_from_slice(bytes);
                    }
                }
                let _ = sock.send_to(&resp, peer).await;
            }
        });
        (addr, hits, handle)
    }

    fn test_tls_config() -> rustls::ClientConfig {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        iroh::tls::CaTlsConfig::default().client_config(provider).unwrap()
    }

    #[tokio::test]
    async fn explicit_relay_policy_never_uses_the_fallback_dns_server() {
        let (fallback, hits, server) = spawn_mock_dns(MockReply::Ipv4(Ipv4Addr::new(198, 51, 100, 99))).await;
        let lookup_host: HostLookup = Arc::new(|_| Box::pin(async { Ok(Vec::new()) }));
        let resolver = DnsResolver::custom(SystemDnsResolver::new(
            lookup_host,
            Arc::new(Vec::new),
            test_tls_config(),
            Some(vec![fallback]),
            false,
        ));
        let timeout = Duration::from_secs(3);
        let _ = resolver.lookup_ipv4("relay.test.", timeout).await;
        let _ = resolver.lookup_ipv6("relay.test.", timeout).await;
        let _ = resolver.lookup_txt("relay.test.", timeout).await;
        assert_eq!(hits.load(Ordering::Relaxed), 0);
        server.abort();
    }

    #[tokio::test]
    async fn address_lookups_prefer_os_resolver_and_escalate_on_empty_or_error() {
        let (fallback_addr, fallback_hits, fallback_server) =
            spawn_mock_dns(MockReply::Ipv4(Ipv4Addr::new(198, 51, 100, 99))).await;

        let os_result: Arc<parking_lot::Mutex<std::io::Result<Vec<IpAddr>>>> =
            Arc::new(parking_lot::Mutex::new(Ok(vec![IpAddr::V4(Ipv4Addr::new(198, 51, 100, 1))])));
        let os_state = os_result.clone();
        let lookup_host: HostLookup = Arc::new(move |_host| {
            let next = match &*os_state.lock() {
                Ok(ips) => Ok(ips.clone()),
                Err(err) => Err(std::io::Error::new(err.kind(), err.to_string())),
            };
            Box::pin(async move { next })
        });

        let resolver = DnsResolver::custom(SystemDnsResolver::new(
            lookup_host,
            Arc::new(Vec::new),
            test_tls_config(),
            Some(vec![fallback_addr]),
            true,
        ));

        // 1. OS resolver returns an IPv4 address -> answered directly without hitting fallback.
        let v4: Vec<_> = resolver.lookup_ipv4("relay.test.", Duration::from_secs(3)).await.unwrap().collect();
        assert_eq!(v4, vec![IpAddr::V4(Ipv4Addr::new(198, 51, 100, 1))]);
        assert_eq!(fallback_hits.load(Ordering::Relaxed), 0);

        // 2. Host is IPv4-only in OS resolver -> IPv6 returns empty without touching fallback.
        let v6: Vec<_> = resolver.lookup_ipv6("relay.test.", Duration::from_secs(3)).await.unwrap().collect();
        assert!(v6.is_empty());
        assert_eq!(fallback_hits.load(Ordering::Relaxed), 0);

        // 3. IP literals bypass both OS lookup and fallback.
        let literal: Vec<_> = resolver.lookup_ipv4("122.51.164.233", Duration::from_secs(3)).await.unwrap().collect();
        assert_eq!(literal, vec![IpAddr::V4(Ipv4Addr::new(122, 51, 164, 233))]);
        assert_eq!(fallback_hits.load(Ordering::Relaxed), 0);

        // 4. OS resolver returns empty (NODATA across families) -> escalates to fallback.
        *os_result.lock() = Ok(Vec::new());
        let escalated_empty: Vec<_> =
            resolver.lookup_ipv4("relay-empty.test.", Duration::from_secs(3)).await.unwrap().collect();
        assert_eq!(escalated_empty, vec![IpAddr::V4(Ipv4Addr::new(198, 51, 100, 99))]);
        assert_eq!(fallback_hits.load(Ordering::Relaxed), 1);

        // 5. OS resolver returns an IO error -> escalates to fallback.
        *os_result.lock() = Err(std::io::Error::other("os dns unavailable"));
        let escalated_err: Vec<_> =
            resolver.lookup_ipv4("relay-err.test.", Duration::from_secs(3)).await.unwrap().collect();
        assert_eq!(escalated_err, vec![IpAddr::V4(Ipv4Addr::new(198, 51, 100, 99))]);
        assert_eq!(fallback_hits.load(Ordering::Relaxed), 2);

        // 6. Smoke-check real `os_host_lookup` on loopback IP literal.
        let loopback = os_host_lookup("127.0.0.1".to_string()).await.unwrap();
        assert!(loopback.contains(&IpAddr::V4(Ipv4Addr::LOCALHOST)));

        fallback_server.abort();
    }

    #[tokio::test]
    async fn txt_lookups_use_libresolv_escalate_on_nodata_and_reread_on_reset() {
        let (addr_primary, primary_hits, server_primary) =
            spawn_mock_dns(MockReply::Txt("relay=https://a.test/")).await;
        let (addr_nodata, nodata_hits, server_nodata) = spawn_mock_dns(MockReply::NoData).await;
        let (addr_fallback, fallback_hits, server_fallback) =
            spawn_mock_dns(MockReply::Txt("relay=https://fallback.test/")).await;

        let active = Arc::new(parking_lot::Mutex::new(vec![addr_primary]));
        let reads = Arc::new(AtomicUsize::new(0));
        let source_active = active.clone();
        let source_reads = reads.clone();
        let read_servers: ServerSource = Arc::new(move || {
            source_reads.fetch_add(1, Ordering::Relaxed);
            source_active.lock().clone()
        });

        let resolver = DnsResolver::custom(SystemDnsResolver::new(
            Arc::new(os_host_lookup),
            read_servers,
            test_tls_config(),
            Some(vec![addr_fallback]),
            true,
        ));

        // Construction must not perform IO.
        assert_eq!(reads.load(Ordering::Relaxed), 0);

        // 1. Primary libresolv server returns a TXT record -> answered without fallback.
        let first: Vec<String> = resolver
            .lookup_txt("_iroh.node.dns.test.", Duration::from_secs(3))
            .await
            .unwrap()
            .map(|r| r.to_string())
            .collect();
        assert_eq!(first, vec!["relay=https://a.test/"]);
        assert_eq!(reads.load(Ordering::Relaxed), 1);
        assert_eq!(primary_hits.load(Ordering::Relaxed), 1);
        assert_eq!(fallback_hits.load(Ordering::Relaxed), 0);

        // 2. Network switches to a VPN DNS proxy returning NOERROR/NODATA; reset() is lazy.
        *active.lock() = vec![addr_nodata];
        resolver.reset();
        assert_eq!(reads.load(Ordering::Relaxed), 1);

        let second: Vec<String> = resolver
            .lookup_txt("_iroh.node.dns.test.", Duration::from_secs(3))
            .await
            .unwrap()
            .map(|r| r.to_string())
            .collect();
        assert_eq!(second, vec!["relay=https://fallback.test/"]);
        assert_eq!(reads.load(Ordering::Relaxed), 2);
        assert_eq!(nodata_hits.load(Ordering::Relaxed), 1);
        assert_eq!(fallback_hits.load(Ordering::Relaxed), 1);

        server_primary.abort();
        server_nodata.abort();
        server_fallback.abort();
    }
}
