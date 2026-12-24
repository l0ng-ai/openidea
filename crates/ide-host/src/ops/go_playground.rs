//! Sharing Go code in the Go Playground (go.dev/play).

use ide_command::command;
use ide_core::{IdeError, IdeResult};
use std::time::Duration;

const SHARE_URL: &str = "https://play.golang.org/share";

/// Uploads `text` as a snippet to the Go Playground, where anyone with the link can read it,
/// and returns the snippet's page.
#[command(trust = always)]
pub async fn go_playground_share(text: String) -> IdeResult<String> {
    let id = share(SHARE_URL, text).await?;
    Ok(format!("https://go.dev/play/p/{id}"))
}

async fn share(url: &str, text: String) -> IdeResult<String> {
    let failed = |e: reqwest::Error| IdeError::unavailable(format!("Go Playground: {e}"));
    let request = ide_http::client::shared()?.post(url).body(text).timeout(Duration::from_secs(30));
    let response = request.send().await.map_err(failed)?;
    let status = response.status();
    let body = response.text().await.map_err(failed)?;
    let answer = body.trim();
    if !status.is_success() {
        // Its own reason is one line of text ("Snippet is too large"); a proxy's error page is not.
        let reason = if answer.is_empty() || answer.len() > 200 || answer.starts_with('<') { "" } else { answer };
        return Err(IdeError::unavailable(format!("Go Playground: {status} {reason}").trim_end()));
    }
    // A captive portal answers 200 with a page of its own.
    let is_id = (1..=64).contains(&answer.len())
        && answer.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
    if is_id { Ok(answer.to_string()) } else { Err(IdeError::unavailable("Go Playground: unexpected answer")) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A server that answers one request with `status` and `body`; the task returns the request.
    async fn server(status: &'static str, body: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/share", listener.local_addr().unwrap());
        let served = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            loop {
                let mut chunk = [0u8; 2048];
                let n = socket.read(&mut chunk).await.unwrap();
                request.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&request);
                let Some((head, sent)) = text.split_once("\r\n\r\n") else { continue };
                let length = head
                    .lines()
                    .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:")?.trim().parse::<usize>().ok());
                if n == 0 || sent.len() >= length.unwrap_or(0) {
                    break;
                }
            }
            let response =
                format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            socket.write_all(response.as_bytes()).await.unwrap();
            String::from_utf8(request).unwrap()
        });
        (url, served)
    }

    async fn error(status: &'static str, body: &'static str) -> String {
        share(&server(status, body).await.0, "package main".into()).await.unwrap_err().message
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn posts_the_text_as_written_and_returns_the_snippet_id() {
        let (url, served) = server("200 OK", "bU_qnr-UjUR\n").await;
        let text = "package main\n\n// привет 🎉\nfunc main() {}\n";
        assert_eq!(share(&url, text.into()).await.unwrap(), "bU_qnr-UjUR");
        let request = served.await.unwrap();
        assert!(request.starts_with("POST /share "));
        assert!(request.ends_with(&format!("\r\n\r\n{text}")));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_answer_that_is_not_a_snippet_id_is_an_error() {
        assert_eq!(
            error("413 Payload Too Large", "Snippet is too large\n").await,
            "Go Playground: 413 Payload Too Large Snippet is too large"
        );
        assert_eq!(error("502 Bad Gateway", "<html>proxy</html>").await, "Go Playground: 502 Bad Gateway");
        assert_eq!(error("200 OK", "<html>Sign in</html>").await, "Go Playground: unexpected answer");
        assert_eq!(error("200 OK", "").await, "Go Playground: unexpected answer");
        assert!(share("http://127.0.0.1:1/share", String::new()).await.is_err());
    }
}

ide_command::domain!(go_playground: go_playground_share);
