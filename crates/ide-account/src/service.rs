//! Requests to the account service.

use ide_core::{IdeError, IdeResult, error::ErrorKind};
use reqwest::{Method, Response};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_BODY: usize = 16 << 20;

pub(crate) struct Service {
    base: String,
}

/// A request that failed: the service's answer, or that there was none.
#[derive(Debug)]
pub(crate) struct Refusal {
    pub status: Option<u16>,
    pub error: IdeError,
}

impl From<IdeError> for Refusal {
    fn from(error: IdeError) -> Self {
        Self { status: None, error }
    }
}

#[derive(Deserialize)]
struct ErrorBody {
    error: ErrorDetail,
}

#[derive(Deserialize)]
struct ErrorDetail {
    message: String,
}

impl Service {
    pub fn new(base: &str) -> Self {
        Self { base: base.trim_end_matches('/').to_owned() }
    }

    pub fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    pub async fn send(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<&Value>,
    ) -> Result<Response, Refusal> {
        let mut request =
            ide_http::client::shared_without_redirects()?.request(method, self.url(path)).timeout(TIMEOUT);
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if let Some(body) = body {
            request = request.header("content-type", "application/json").body(body.to_string());
        }
        let response = request.send().await.map_err(unreachable)?;
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        let message = json::<ErrorBody>(response)
            .await
            .map_or_else(|_| format!("The OpenIDEA service answered HTTP {status}"), |body| body.error.message);
        let kind = match status.as_u16() {
            400 | 422 => ErrorKind::InvalidInput,
            401 | 403 => ErrorKind::PermissionDenied,
            404 => ErrorKind::NotFound,
            409 => ErrorKind::AlreadyExists,
            _ => ErrorKind::Unavailable,
        };
        Err(Refusal { status: Some(status.as_u16()), error: IdeError::new(kind, message) })
    }
}

fn unreachable(e: reqwest::Error) -> IdeError {
    let kind = if e.is_timeout() { ErrorKind::TimedOut } else { ErrorKind::Io };
    let cause = ide_http::client::describe(&e.without_url());
    IdeError::new(kind, format!("Can't reach the OpenIDEA service: {cause}"))
}

pub(crate) async fn json<T: DeserializeOwned>(mut response: Response) -> IdeResult<T> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(unreachable)? {
        if bytes.len() + chunk.len() > MAX_BODY {
            return Err(IdeError::new(ErrorKind::Protocol, "The OpenIDEA service's answer is too large"));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|e| unexpected(&e))
}

pub(crate) fn unexpected(e: &serde_json::Error) -> IdeError {
    IdeError::new(ErrorKind::Protocol, format!("Unexpected answer of the OpenIDEA service: {e}"))
}

/// The answer as a type of the UI, whose fields are the service's in camel case.
pub(crate) async fn camel_case<T: DeserializeOwned>(response: Response) -> IdeResult<T> {
    serde_json::from_value(camel_case_keys(json(response).await?)).map_err(|e| unexpected(&e))
}

fn camel_case_keys(value: Value) -> Value {
    match value {
        Value::Array(items) => items.into_iter().map(camel_case_keys).collect(),
        Value::Object(fields) => {
            Value::Object(fields.into_iter().map(|(key, value)| (camel(&key), camel_case_keys(value))).collect())
        }
        other => other,
    }
}

fn camel(key: &str) -> String {
    let mut words = key.split('_');
    let first = words.next().unwrap_or_default().to_owned();
    words.fold(first, |name, word| {
        let mut letters = word.chars();
        name + &letters.next().map(|c| c.to_ascii_uppercase().to_string()).unwrap_or_default() + letters.as_str()
    })
}
