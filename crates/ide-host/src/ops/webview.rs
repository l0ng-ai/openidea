//! JavaScript debugger attach targets: Chromium DevTools endpoints (`/json/list`) and the
//! target records both a manual CDP endpoint and an Android WebView expose.

use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use specta::Type;
use std::time::Duration;
use url::Host;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);

/// One debuggable page/target from a CDP endpoint's `/json/list`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JsCdpTarget {
    pub id: String,
    pub title: String,
    pub url: String,
    /// Chromium target type (`page`, `webview`, `iframe`, …).
    pub kind: String,
    pub web_socket_debugger_url: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JsCdpDiscovery {
    pub address: String,
    pub port: u16,
    pub targets: Vec<JsCdpTarget>,
}

/// The endpoint an Android WebView was forwarded to, with the pages it exposes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidWebViewEndpoint {
    pub port: u16,
    pub targets: Vec<JsCdpTarget>,
}

#[derive(Debug, PartialEq, Eq)]
struct CdpAddress {
    scheme: &'static str,
    host: String,
    port: u16,
    target_id: Option<String>,
}

impl CdpAddress {
    fn url(&self) -> String {
        let host = if self.host.contains(':') { format!("[{}]", self.host) } else { self.host.clone() };
        let port = match (self.scheme, self.port) {
            ("http", 80) | ("https", 443) => String::new(),
            _ => format!(":{}", self.port),
        };
        format!("{}://{}{}/json/list", self.scheme, host, port)
    }
}

fn target_id_from_path(path: &str) -> Option<String> {
    let mut parts = path.split('/').filter(|p| !p.is_empty());
    while let Some(part) = parts.next() {
        if part == "devtools" && parts.next() == Some("page") {
            return parts.next().map(str::to_owned);
        }
    }
    None
}

fn parse_cdp_endpoint(raw: &str) -> IdeResult<CdpAddress> {
    let value = raw.trim();
    if value.is_empty() {
        return Err(IdeError::invalid(
            "Enter a CDP endpoint, e.g. 127.0.0.1:9222 or ws://127.0.0.1:9222/devtools/page/…",
        ));
    }
    if value.contains("://") {
        let url = url::Url::parse(value)
            .map_err(|e| IdeError::invalid(format!("'{value}' is not a valid CDP endpoint: {e}")))?;
        let scheme = match url.scheme() {
            "http" | "ws" => "http",
            "https" | "wss" => "https",
            other => {
                return Err(IdeError::invalid(format!(
                    "Unsupported CDP endpoint scheme '{other}': enter host:port, http(s):// or ws(s)://"
                )));
            }
        };
        let host = match url.host() {
            Some(Host::Domain(host)) => host.to_owned(),
            Some(Host::Ipv4(ip)) => ip.to_string(),
            Some(Host::Ipv6(ip)) => ip.to_string(),
            None => return Err(IdeError::invalid(format!("'{value}' has no host"))),
        };
        let port = url.port().or_else(|| match url.scheme() {
            "http" | "ws" => Some(80),
            "https" | "wss" => Some(443),
            _ => None,
        });
        let Some(port) = port.filter(|p| *p != 0) else {
            return Err(IdeError::invalid(format!("'{value}' has no usable port")));
        };
        return Ok(CdpAddress { scheme, host, port, target_id: target_id_from_path(url.path()) });
    }
    let (host, port) = value
        .rsplit_once(':')
        .ok_or_else(|| IdeError::invalid("Enter a CDP endpoint as host:port, e.g. 127.0.0.1:9222"))?;
    let host = host.trim().trim_start_matches('[').trim_end_matches(']');
    if host.is_empty() || host.chars().any(|c| c.is_whitespace() || c.is_control() || c == '/') {
        return Err(IdeError::invalid(format!("'{host}' is not a valid CDP endpoint host")));
    }
    let port = port
        .trim()
        .parse::<u16>()
        .ok()
        .filter(|p| *p != 0)
        .ok_or_else(|| IdeError::invalid("CDP endpoint port must be a number from 1 to 65535"))?;
    Ok(CdpAddress { scheme: "http", host: host.to_owned(), port, target_id: None })
}

fn parse_targets(value: &Value, target_id: Option<&str>) -> IdeResult<Vec<JsCdpTarget>> {
    let list = value.as_array().ok_or_else(|| {
        IdeError::unavailable("The CDP endpoint answered /json/list with something other than a list of targets")
    })?;
    let text = |item: &Value, key: &str| item.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
    let mut out = Vec::new();
    for item in list {
        let kind = text(item, "type");
        // Workers and service workers are separate targets; attaching to them is not a page.
        if !matches!(kind.as_str(), "page" | "webview" | "iframe") {
            continue;
        }
        let id = text(item, "id");
        if id.is_empty() || target_id.is_some_and(|wanted| wanted != id.as_str()) {
            continue;
        }
        let ws = text(item, "webSocketDebuggerUrl");
        out.push(JsCdpTarget {
            id,
            title: text(item, "title"),
            url: text(item, "url"),
            kind,
            web_socket_debugger_url: (!ws.is_empty()).then_some(ws),
        });
    }
    Ok(out)
}

/// Reads and filters the page targets of a CDP endpoint.
pub async fn discover_cdp_targets(raw: &str) -> IdeResult<JsCdpDiscovery> {
    let address = parse_cdp_endpoint(raw)?;
    let url = address.url();
    let client = reqwest::Client::builder()
        .tls_backend_preconfigured(ide_http::client::tls_config()?)
        .no_proxy()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| IdeError::internal(e.to_string()))?;
    let response = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| {
            let reason = if e.is_connect() {
                "connection failed".to_owned()
            } else if e.is_timeout() {
                "timed out".to_owned()
            } else {
                e.to_string()
            };
            IdeError::unavailable(format!(
                "Could not reach CDP endpoint {}:{}: {reason}. Make sure the target is running with remote debugging enabled.",
                address.host, address.port
            ))
        })?;
    let status = response.status();
    if !status.is_success() {
        return Err(IdeError::unavailable(format!(
            "CDP endpoint {}:{} answered /json/list with HTTP {status}",
            address.host, address.port
        )));
    }
    let body = response.text().await.map_err(|e| {
        IdeError::unavailable(format!(
            "CDP endpoint {}:{} returned an unreadable body: {e}",
            address.host, address.port
        ))
    })?;
    let value: Value = serde_json::from_str(&body).map_err(|e| {
        IdeError::unavailable(format!("CDP endpoint {}:{} returned invalid JSON: {e}", address.host, address.port))
    })?;
    let targets = parse_targets(&value, address.target_id.as_deref())?;
    Ok(JsCdpDiscovery { address: address.host, port: address.port, targets })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_host_port_http_and_websocket_endpoints() {
        assert_eq!(
            parse_cdp_endpoint("127.0.0.1:9222").unwrap(),
            CdpAddress { scheme: "http", host: "127.0.0.1".into(), port: 9222, target_id: None }
        );
        assert_eq!(parse_cdp_endpoint("http://localhost:9222").unwrap().url(), "http://localhost:9222/json/list");
        let ws = parse_cdp_endpoint("ws://[::1]:9333/devtools/page/ABC123").unwrap();
        assert_eq!(ws.scheme, "http");
        assert_eq!(ws.host, "::1");
        assert_eq!(ws.port, 9333);
        assert_eq!(ws.target_id.as_deref(), Some("ABC123"));
        assert_eq!(ws.url(), "http://[::1]:9333/json/list");
        assert_eq!(
            parse_cdp_endpoint("wss://example.test/devtools/page/X").unwrap().url(),
            "https://example.test/json/list"
        );
    }

    #[test]
    fn rejects_endpoints_without_a_host_or_valid_port() {
        for bad in ["", "localhost", "ftp://localhost:9222", "localhost:0", "localhost:70000", ":9222"] {
            assert!(parse_cdp_endpoint(bad).is_err(), "{bad:?} should be rejected");
        }
    }

    #[test]
    fn keeps_page_targets_and_can_select_one_by_target_id() {
        let list = json!([
            { "id": "A", "title": "App", "url": "https://app.test/", "type": "page", "webSocketDebuggerUrl": "ws://127.0.0.1:9222/devtools/page/A" },
            { "id": "W", "title": "Worker", "url": "https://app.test/sw.js", "type": "service_worker", "webSocketDebuggerUrl": "ws://127.0.0.1:9222/devtools/page/W" },
            { "id": "F", "title": "Frame", "url": "https://app.test/frame", "type": "iframe" }
        ]);
        let all = parse_targets(&list, None).unwrap();
        assert_eq!(all.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["A", "F"]);
        let one = parse_targets(&list, Some("A")).unwrap();
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].title, "App");
        assert!(one[0].web_socket_debugger_url.is_some());
        assert!(parse_targets(&list, Some("F")).unwrap()[0].web_socket_debugger_url.is_none());
        assert!(parse_targets(&json!({ "error": "nope" }), None).is_err());
    }

    #[tokio::test]
    async fn discovers_page_targets_from_a_live_http_endpoint() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let body = r#"[{"id":"PAGE1","title":"Shop","url":"http://localhost:5173/","type":"page","webSocketDebuggerUrl":"ws://127.0.0.1:9222/devtools/page/PAGE1"},{"id":"SW","title":"Worker","url":"http://localhost:5173/sw.js","type":"service_worker","webSocketDebuggerUrl":"ws://127.0.0.1:9222/devtools/page/SW"}]"#;
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0u8; 2048];
            let read = socket.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..read]);
            assert!(request.starts_with("GET /json/list "), "{request}");
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let found = discover_cdp_targets(&format!("127.0.0.1:{port}")).await.unwrap();
        server.await.unwrap();
        assert_eq!(found.address, "127.0.0.1");
        assert_eq!(found.port, port);
        assert_eq!(found.targets.len(), 1);
        assert_eq!(found.targets[0].title, "Shop");
        assert_eq!(found.targets[0].url, "http://localhost:5173/");
    }
}
