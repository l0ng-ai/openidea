//! Sign-in in the web browser (RFC 8252): the service sends the browser back to a listener on
//! this computer with a one-time code, which only this process can exchange for a session, as
//! it alone knows the PKCE verifier.

use crate::service::{self, Service};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ide_core::{IdeError, IdeResult, error::ErrorKind};
use reqwest::Method;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// How long the user has to finish signing in: as long as the service keeps the attempt.
const WAIT: Duration = Duration::from_secs(10 * 60);
const MAX_REQUEST: usize = 64 << 10;
const MAX_DEVICE_NAME: usize = 100;
const CALLBACK: &str = "/callback";

#[derive(Deserialize)]
struct SessionToken {
    token: String,
}

/// 244 random bits from the operating system.
fn random() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

fn failed(message: impl Into<String>) -> IdeError {
    IdeError::new(ErrorKind::PermissionDenied, message)
}

pub(crate) async fn run(
    service: &Service,
    device: &str,
    open: impl FnOnce(&str) -> IdeResult<()>,
) -> IdeResult<String> {
    let io = |e: std::io::Error| IdeError::new(ErrorKind::Io, format!("Can't listen for the browser's answer: {e}"));
    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(io)?;
    let port = listener.local_addr().map_err(io)?.port();
    let (state, verifier) = (random(), random());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let device: String = device.trim().chars().take(MAX_DEVICE_NAME / 2).collect();
    let mut page = reqwest::Url::parse(&service.url("/v1/auth/github/start"))
        .map_err(|e| IdeError::internal(format!("account service address: {e}")))?;
    page.query_pairs_mut()
        .append_pair("redirect_uri", &format!("http://127.0.0.1:{port}{CALLBACK}"))
        .append_pair("state", &state)
        .append_pair("code_challenge", &challenge)
        .append_pair("device_name", if device.is_empty() { "OpenIDEA" } else { &device });
    open(page.as_str())?;
    tokio::time::timeout(WAIT, finish(service, &listener, &state, &verifier))
        .await
        .map_err(|_| IdeError::new(ErrorKind::TimedOut, "The sign-in was not finished in the browser in time"))?
}

/// Waits for the browser to come back, exchanges its code and tells the browser how it went.
async fn finish(service: &Service, listener: &TcpListener, state: &str, verifier: &str) -> IdeResult<String> {
    loop {
        let (mut stream, _) = listener
            .accept()
            .await
            .map_err(|e| IdeError::new(ErrorKind::Io, format!("The browser sign-in failed: {e}")))?;
        let Some(answer) = read(&mut stream).await.and_then(|target| answer(&target, state)) else {
            // The tab's icon, or a page that is not this sign-in's.
            respond(&mut stream, "404 Not Found", "").await;
            continue;
        };
        let outcome = match answer {
            Answer::Code(code) => exchange(service, &code, verifier).await,
            Answer::Error(reason) if reason == "access_denied" => Err(failed("The sign-in was cancelled on GitHub")),
            Answer::Error(_) => Err(failed("GitHub could not confirm the sign-in. Try again.")),
        };
        let page = match &outcome {
            Ok(_) => page("Signed in to OpenIDEA", "You can close this tab and return to OpenIDEA."),
            Err(_) => page("Sign-in failed", "Return to OpenIDEA to see why and try again."),
        };
        respond(&mut stream, "200 OK", &page).await;
        return outcome;
    }
}

async fn exchange(service: &Service, code: &str, verifier: &str) -> IdeResult<String> {
    let body = serde_json::json!({ "code": code, "code_verifier": verifier });
    let response =
        service.send(Method::POST, "/v1/auth/token", None, Some(&body)).await.map_err(|refusal| refusal.error)?;
    service::json::<SessionToken>(response).await.map(|session| session.token)
}

enum Answer {
    Code(String),
    Error(String),
}

/// What the request for `target` brings back, if it belongs to the sign-in `state`.
fn answer(target: &str, state: &str) -> Option<Answer> {
    let url = reqwest::Url::parse("http://127.0.0.1").ok()?.join(target).ok()?;
    let value = |name: &str| url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned());
    if url.path() != CALLBACK || value("state").as_deref() != Some(state) {
        return None;
    }
    value("error").map(Answer::Error).or_else(|| value("code").map(Answer::Code))
}

/// The address a `GET` asks for.
async fn read(stream: &mut TcpStream) -> Option<String> {
    let mut bytes = Vec::new();
    let mut buffer = [0; 4096];
    while !bytes.windows(4).any(|w| w == b"\r\n\r\n") {
        // Browsers open connections ahead that they never use: don't let one hold up the rest.
        let count = tokio::time::timeout(Duration::from_secs(2), stream.read(&mut buffer)).await.ok()?.ok()?;
        if count == 0 || bytes.len() + count > MAX_REQUEST {
            return None;
        }
        bytes.extend_from_slice(&buffer[..count]);
    }
    let head = String::from_utf8_lossy(&bytes);
    let mut line = head.lines().next()?.split(' ');
    (line.next() == Some("GET")).then(|| line.next().map(str::to_owned)).flatten()
}

fn page(title: &str, text: &str) -> String {
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>{title}</title>\
         <style>:root{{color-scheme:light dark}}body{{font-family:system-ui,sans-serif;margin:4em auto;\
         max-width:32em;padding:0 1em}}h1{{font-size:1.25em}}</style></head>\
         <body><h1>{title}</h1><p>{text}</p></body></html>"
    )
}

async fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(format!("{head}{body}").as_bytes()).await;
    let _ = stream.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_only_the_answer_of_this_sign_in() {
        assert!(matches!(answer("/callback?code=a%2Bb&state=s", "s"), Some(Answer::Code(code)) if code == "a+b"));
        assert!(matches!(answer("/callback?error=access_denied&state=s", "s"), Some(Answer::Error(_))));
        assert!(answer("/callback?code=a&state=other", "s").is_none());
        assert!(answer("/callback?code=a", "s").is_none());
        assert!(answer("/favicon.ico?code=a&state=s", "s").is_none());
        assert!(answer("/callback?state=s", "s").is_none());
    }
}
