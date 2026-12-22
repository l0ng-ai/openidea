//! Cookie jar: cookies of responses are kept per project and sent with later requests
//! that match their domain, path and expiry (IDEA's `http-client.cookies`). The jar lives
//! in the app data folder, not in the project: it holds session credentials.

use ide_core::private_temp::write_private;
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use reqwest::Url;
use reqwest::header::{HeaderMap, HeaderValue, SET_COOKIE};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::net::IpAddr;
use std::path::PathBuf;

/// The oldest cookies beyond this are dropped (IDEA keeps as many).
pub const MAX_COOKIES: usize = 300;

/// Name and value of a longer cookie are ignored, as browsers do.
const MAX_COOKIE_BYTES: usize = 4096;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HttpCookie {
    pub name: String,
    pub value: String,
    /// Lower case, without a leading dot.
    pub domain: String,
    /// Sent to `domain` only, not to its subdomains (no `Domain` attribute).
    pub host_only: bool,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    /// Unix epoch, ms. `None` for a session cookie: kept until it is cleared.
    pub expires_ms: Option<f64>,
}

impl HttpCookie {
    /// The cookie of one `Set-Cookie` value received from `url` (RFC 6265 §5.3); `None` when
    /// the response may not set it.
    fn received(header: &str, url: &Url, now_ms: f64) -> Option<Self> {
        let parsed = cookie::Cookie::parse(header).ok()?;
        let host = url.host_str()?.to_ascii_lowercase();
        if parsed.name().is_empty() || parsed.name().len() + parsed.value().len() > MAX_COOKIE_BYTES {
            return None;
        }
        // A value that cannot be sent back would fail every later request to the site.
        HeaderValue::from_str(header).ok()?;
        let secure = parsed.secure() == Some(true);
        if secure && !is_secure(url) {
            return None;
        }
        // A public suffix (`com`, `co.uk`, `github.io`) would reach unrelated sites: only the host of
        // that very name may set such a cookie, and only for itself.
        let (domain, host_only) = match parsed.domain().map(str::to_ascii_lowercase).filter(|d| !d.is_empty()) {
            None => (host, true),
            Some(domain) if domain == host => (host, is_public_suffix(&domain)),
            Some(domain) if is_subdomain(&host, &domain) && !is_public_suffix(&domain) => (domain, false),
            Some(_) => return None,
        };
        let expires_ms = match parsed.max_age() {
            Some(age) => Some(now_ms + age.whole_seconds() as f64 * 1000.0),
            None => parsed.expires_datetime().map(|at| at.unix_timestamp() as f64 * 1000.0),
        };
        Some(Self {
            name: parsed.name().to_owned(),
            value: parsed.value().to_owned(),
            domain,
            host_only,
            path: parsed.path().filter(|p| p.starts_with('/')).map_or_else(|| default_path(url), str::to_owned),
            secure,
            http_only: parsed.http_only() == Some(true),
            expires_ms,
        })
    }

    fn is_same(&self, other: &Self) -> bool {
        self.name == other.name && self.domain == other.domain && self.path == other.path
    }

    fn expired(&self, now_ms: f64) -> bool {
        self.expires_ms.is_some_and(|at| at <= now_ms)
    }

    fn matches(&self, url: &Url, now_ms: f64) -> bool {
        let Some(host) = url.host_str().map(str::to_ascii_lowercase) else { return false };
        (host == self.domain || !self.host_only && is_subdomain(&host, &self.domain))
            && path_matches(url.path(), &self.path)
            && (!self.secure || is_secure(url))
            && !self.expired(now_ms)
    }

    /// Whether this cookie, read by a script a moment ago, belongs to `url`; it may have expired since.
    pub(crate) fn belongs_to(&self, url: &Url) -> bool {
        self.matches(url, f64::NEG_INFINITY)
    }

    /// As scripts see it. `expires` is in ms since the Unix epoch, `null` for a session cookie.
    pub(crate) fn for_script(&self) -> serde_json::Value {
        serde_json::json!({
            "name": self.name,
            "value": self.value,
            "domain": self.domain,
            "path": self.path,
            "secure": self.secure,
            "httpOnly": self.http_only,
            "expires": self.expires_ms.map(f64::round),
        })
    }
}

/// The cookies a response from `url` sets, by the rules of the jar: one it may not set is left out.
pub(crate) fn set_by_response(url: &str, headers: &[(String, String)]) -> Vec<HttpCookie> {
    let Ok(url) = url.parse::<Url>() else { return Vec::new() };
    let now = now_ms();
    headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case(SET_COOKIE.as_str()))
        .filter_map(|(_, value)| HttpCookie::received(value, &url, now))
        .collect()
}

/// `host` lies below `domain`; never true of an IP address.
fn is_subdomain(host: &str, domain: &str) -> bool {
    ip(host).is_none() && host.strip_suffix(domain).is_some_and(|rest| rest.ends_with('.'))
}

/// Listed in the Public Suffix List, or a top-level name it does not know (`localhost`, `test`).
fn is_public_suffix(domain: &str) -> bool {
    psl::suffix(domain.as_bytes()).is_some_and(|suffix| suffix.as_bytes() == domain.as_bytes())
}

fn ip(host: &str) -> Option<IpAddr> {
    host.trim_start_matches('[').trim_end_matches(']').parse().ok()
}

/// HTTPS, or a server on this machine, which browsers trust with `Secure` cookies too.
fn is_secure(url: &Url) -> bool {
    url.scheme() == "https"
        || url.host_str().is_some_and(|host| {
            host == "localhost" || host.ends_with(".localhost") || ip(host).is_some_and(|ip| ip.is_loopback())
        })
}

/// The folder of the request path (RFC 6265 §5.1.4).
fn default_path(url: &Url) -> String {
    match url.path().rfind('/') {
        None | Some(0) => "/".to_owned(),
        Some(end) => url.path()[..end].to_owned(),
    }
}

fn path_matches(path: &str, cookie_path: &str) -> bool {
    path.strip_prefix(cookie_path)
        .is_some_and(|rest| rest.is_empty() || cookie_path.ends_with('/') || rest.starts_with('/'))
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or_default()
}

/// Puts `cookie` last, replacing the one it updates; an expired one only removes it.
fn put(cookies: &mut Vec<HttpCookie>, cookie: HttpCookie, now_ms: f64) {
    cookies.retain(|c| !c.is_same(&cookie));
    if !cookie.expired(now_ms) {
        cookies.push(cookie);
    }
}

/// The jar as one request and its redirects see it. What they receive is kept apart, so
/// saving it does not undo what another request saved meanwhile.
#[derive(Debug, Default)]
pub struct RequestCookies {
    cookies: Vec<HttpCookie>,
    received: Vec<HttpCookie>,
}

impl RequestCookies {
    /// Takes the `Set-Cookie` headers of a response from `url`.
    pub(crate) fn receive(&mut self, url: &Url, headers: &HeaderMap) {
        let now = now_ms();
        for header in headers.get_all(SET_COOKIE) {
            if let Some(cookie) = HttpCookie::received(&String::from_utf8_lossy(header.as_bytes()), url, now) {
                put(&mut self.cookies, cookie.clone(), now);
                self.received.push(cookie);
            }
        }
    }

    /// The cookies that go to `url`, longer paths first.
    pub(crate) fn matching(&self, url: &Url) -> Vec<&HttpCookie> {
        let now = now_ms();
        let mut cookies: Vec<&HttpCookie> = self.cookies.iter().filter(|c| c.matches(url, now)).collect();
        cookies.sort_by_key(|c| std::cmp::Reverse(c.path.len()));
        cookies
    }

    /// The `Cookie` value for `url`: `written` (the request's own header), then the jar's cookies
    /// it does not name, longer paths first. `None` when the jar adds nothing.
    pub(crate) fn header(&self, url: &Url, written: Option<&str>) -> Option<String> {
        let own: Vec<&str> = written
            .unwrap_or_default()
            .split(';')
            .map(|pair| pair.split('=').next().unwrap_or_default().trim())
            .collect();
        let mut jar = self.matching(url);
        jar.retain(|c| !own.contains(&c.name.as_str()));
        if jar.is_empty() {
            return None;
        }
        let written = written.map(|w| w.trim().trim_end_matches(';').to_owned()).filter(|w| !w.is_empty());
        let pairs = written.into_iter().chain(jar.into_iter().map(|c| format!("{}={}", c.name, c.value)));
        Some(pairs.collect::<Vec<_>>().join("; "))
    }
}

/// The saved cookies of one project.
pub struct CookieJar {
    file: PathBuf,
    lock: Mutex<()>,
}

impl CookieJar {
    pub fn new(file: PathBuf) -> Self {
        Self { file, lock: Mutex::new(()) }
    }

    fn read(&self) -> Vec<HttpCookie> {
        let now = now_ms();
        let mut cookies: Vec<HttpCookie> =
            std::fs::read_to_string(&self.file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        cookies.retain(|c| !c.expired(now));
        cookies
    }

    fn write(&self, cookies: &[HttpCookie]) -> IdeResult<()> {
        if let Some(dir) = self.file.parent() {
            crate::history::create_private_dir(dir)?;
        }
        let json = serde_json::to_string_pretty(cookies).map_err(|e| IdeError::internal(e.to_string()))?;
        Ok(write_private(&self.file, json.as_bytes())?)
    }

    /// Cookies that have not expired, oldest first.
    pub fn list(&self) -> Vec<HttpCookie> {
        let _g = self.lock.lock();
        self.read()
    }

    /// Names of the cookies sent to `url`, to show before a request is approved.
    pub fn names_for(&self, url: &str) -> Vec<String> {
        let Ok(url) = url.parse::<Url>() else { return Vec::new() };
        let now = now_ms();
        self.list().into_iter().filter(|c| c.matches(&url, now)).map(|c| c.name).collect()
    }

    /// The cookies a request starts with.
    pub fn for_request(&self) -> RequestCookies {
        RequestCookies { cookies: self.list(), received: Vec::new() }
    }

    /// Saves what a request received, dropping the oldest cookies beyond [`MAX_COOKIES`].
    pub fn save(&self, request: RequestCookies) -> IdeResult<()> {
        if request.received.is_empty() {
            return Ok(());
        }
        let _g = self.lock.lock();
        let now = now_ms();
        let mut cookies = self.read();
        for cookie in request.received {
            put(&mut cookies, cookie, now);
        }
        let excess = cookies.len().saturating_sub(MAX_COOKIES);
        cookies.drain(..excess);
        self.write(&cookies)
    }

    /// Deletes one cookie, identified like a response would update it.
    pub fn remove(&self, name: &str, domain: &str, path: &str) -> IdeResult<()> {
        let _g = self.lock.lock();
        let mut cookies = self.read();
        cookies.retain(|c| !(c.name == name && c.domain == domain && c.path == path));
        self.write(&cookies)
    }

    pub fn clear(&self) -> IdeResult<()> {
        let _g = self.lock.lock();
        match std::fs::remove_file(&self.file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: f64 = 1_800_000_000_000.0;

    fn url(s: &str) -> Url {
        s.parse().unwrap()
    }

    fn received(header: &str, from: &str) -> Option<HttpCookie> {
        HttpCookie::received(header, &url(from), NOW)
    }

    #[test]
    fn domains_follow_the_attribute() {
        let host_only = received("a=1", "https://api.example.com/").unwrap();
        assert!(host_only.host_only);
        assert!(host_only.matches(&url("https://api.example.com/x"), NOW));
        assert!(!host_only.matches(&url("https://v1.api.example.com/"), NOW));

        let shared = received("a=1; Domain=.Example.com", "https://api.example.com/").unwrap();
        assert_eq!((shared.domain.as_str(), shared.host_only), ("example.com", false));
        assert!(shared.matches(&url("https://example.com/"), NOW));
        assert!(shared.matches(&url("https://other.example.com/"), NOW));
        assert!(!shared.matches(&url("https://notexample.com/"), NOW));

        // The host itself named: its subdomains get the cookie too.
        let named = received("a=1; Domain=example.com", "https://example.com/").unwrap();
        assert!(named.matches(&url("https://api.example.com/"), NOW));
    }

    #[test]
    fn foreign_domains_and_unsendable_values_are_refused() {
        for (header, from) in [
            ("a=1; Domain=other.com", "https://example.com/"),
            ("a=1; Domain=api.example.com", "https://example.com/"),
            ("a=1; Domain=com", "https://example.com/"),
            ("a=1; Domain=co.uk", "https://foo.example.co.uk/"),
            ("a=1; Domain=github.io", "https://me.github.io/"),
            ("a=1; Domain=test", "http://app.test/"),
            ("a=1; Domain=0.0.1", "http://127.0.0.1/"),
            ("a=\u{1}", "https://example.com/"),
            ("=1", "https://example.com/"),
        ] {
            assert_eq!(received(header, from), None, "{header}");
        }
    }

    #[test]
    fn domains_below_a_public_suffix_are_shared() {
        for (domain, from, other) in [
            ("example.co.uk", "https://foo.example.co.uk/", "https://bar.example.co.uk/"),
            ("app.test", "http://api.app.test/", "http://app.test/"),
        ] {
            let cookie = received(&format!("a=1; Domain={domain}"), from).unwrap();
            assert!(cookie.matches(&url(other), NOW), "{domain}");
        }
        // The suffix's own host keeps its cookie to itself.
        for (domain, own, below) in [
            ("github.io", "https://github.io/", "https://me.github.io/"),
            ("localhost", "http://localhost/", "http://app.localhost/"),
        ] {
            let cookie = received(&format!("a=1; Domain={domain}"), own).unwrap();
            assert!(cookie.host_only && cookie.matches(&url(own), NOW), "{domain}");
            assert!(!cookie.matches(&url(below), NOW), "{domain}");
        }
    }

    #[test]
    fn paths_match_whole_segments() {
        let folder = received("a=1", "https://example.com/api/login").unwrap();
        assert_eq!(folder.path, "/api");
        for (path, sent) in [("/api", true), ("/api/", true), ("/api/users", true), ("/apiv2", false), ("/", false)] {
            assert_eq!(folder.matches(&url(&format!("https://example.com{path}")), NOW), sent, "{path}");
        }
        assert_eq!(received("a=1", "https://example.com/login").unwrap().path, "/");
        assert_eq!(received("a=1; Path=/x/", "https://example.com/login").unwrap().path, "/x/");
        assert_eq!(received("a=1; Path=x", "https://example.com/a/b").unwrap().path, "/a");
    }

    #[test]
    fn secure_cookies_need_https_or_this_machine() {
        assert_eq!(received("a=1; Secure", "http://example.com/"), None);
        let secure = received("a=1; Secure; Domain=example.com", "https://example.com/").unwrap();
        assert!(!secure.matches(&url("http://example.com/"), NOW));
        for local in ["http://localhost:8000/", "http://127.0.0.1/", "http://[::1]:3000/", "http://app.localhost/"] {
            let cookie = received("a=1; Secure", local).unwrap();
            assert!(cookie.matches(&url(local), NOW), "{local}");
        }
    }

    #[test]
    fn max_age_wins_over_expires() {
        let expires = "Expires=Wed, 21 Oct 2065 07:28:00 GMT";
        assert_eq!(received("a=1", "https://e.com/").unwrap().expires_ms, None);
        assert_eq!(
            received(&format!("a=1; {expires}"), "https://e.com/").unwrap().expires_ms,
            Some(3_023_335_680_000.0)
        );
        let aged = received(&format!("a=1; Max-Age=60; {expires}"), "https://e.com/").unwrap();
        assert_eq!(aged.expires_ms, Some(NOW + 60_000.0));
        assert!(aged.matches(&url("https://e.com/"), NOW + 59_000.0));
        assert!(!aged.matches(&url("https://e.com/"), NOW + 60_000.0));
        assert!(received("a=1; Max-Age=0", "https://e.com/").unwrap().expired(NOW));
        assert!(received("a=; Expires=Thu, 01-Jan-1970 00:00:01 GMT", "https://e.com/").unwrap().expired(NOW));
    }

    #[test]
    fn the_request_header_keeps_its_own_cookies() {
        let page = url("https://e.com/api/x");
        let cookies = RequestCookies {
            cookies: vec![
                received("session=jar", "https://e.com/").unwrap(),
                received("deep=1; Path=/api", "https://e.com/").unwrap(),
            ],
            received: vec![],
        };
        assert_eq!(cookies.header(&page, None).unwrap(), "deep=1; session=jar");
        assert_eq!(cookies.header(&page, Some("session=mine; b=2;")).unwrap(), "session=mine; b=2; deep=1");
        assert_eq!(cookies.header(&page, Some("session=mine; deep=2")), None);
        assert_eq!(cookies.header(&url("https://other.com/"), Some("a=1")), None);
    }

    #[test]
    fn the_jar_survives_a_restart_and_merges_requests() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("http-cookies").join("p.json");
        let jar = CookieJar::new(file.clone());
        let page = url("http://localhost:8000/login");
        let respond = |request: &mut RequestCookies, values: &[&str]| {
            let mut headers = HeaderMap::new();
            for value in values {
                headers.append(SET_COOKIE, value.parse().unwrap());
            }
            request.receive(&page, &headers);
        };
        let names = |jar: &CookieJar| jar.list().into_iter().map(|c| c.name).collect::<Vec<_>>();

        // Two requests at once: neither undoes the other.
        let (mut one, mut two) = (jar.for_request(), jar.for_request());
        respond(&mut one, &["a=1", "b=1"]);
        respond(&mut two, &["c=1"]);
        jar.save(one).unwrap();
        jar.save(two).unwrap();
        assert_eq!(names(&jar), ["a", "b", "c"]);

        // Logging out removes the cookie.
        let mut logout = jar.for_request();
        respond(&mut logout, &["a=; Max-Age=0"]);
        jar.save(logout).unwrap();
        let reopened = CookieJar::new(file.clone());
        assert_eq!(names(&reopened), ["b", "c"]);

        reopened.remove("b", "localhost", "/").unwrap();
        assert_eq!(names(&reopened), ["c"]);
        reopened.clear().unwrap();
        reopened.clear().unwrap();
        assert!(names(&jar).is_empty() && !file.exists());

        std::fs::write(&file, "not json").unwrap();
        assert!(jar.list().is_empty());
    }

    #[test]
    fn the_oldest_cookies_are_dropped() {
        let tmp = tempfile::tempdir().unwrap();
        let jar = CookieJar::new(tmp.path().join("p.json"));
        let mut request = jar.for_request();
        let mut headers = HeaderMap::new();
        for i in 0..MAX_COOKIES + 2 {
            headers.append(SET_COOKIE, format!("c{i}=1").parse().unwrap());
        }
        request.receive(&url("https://e.com/"), &headers);
        jar.save(request).unwrap();
        let cookies = jar.list();
        assert_eq!((cookies.len(), cookies[0].name.as_str()), (MAX_COOKIES, "c2"));
    }
}
