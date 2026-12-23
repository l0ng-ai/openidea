//! The optional OpenIDEA account. Signing in happens in the web browser; this computer keeps
//! only the session's token, in the OS credential store. Nothing in the IDE requires it.

pub mod reviews;
mod service;
mod sign_in;

use ide_core::{CancellationToken, IdeResult};
use ide_ssh::secrets::SecretFile;
use parking_lot::Mutex;
use reqwest::Method;
use reviews::News;
use serde::{Deserialize, Serialize};
use service::{Refusal, Service};
use std::path::PathBuf;

const TOKEN: &str = "session";
#[cfg(debug_assertions)]
const DEVELOPMENT_SERVICE: Option<&str> = Some("https://api-staging.openidea.sh");
#[cfg(not(debug_assertions))]
const DEVELOPMENT_SERVICE: Option<&str> = None;

/// The account service this build uses (`OPENIDEA_CLOUD_URL` at compile time; development builds
/// use staging). Without one the IDE offers no account.
pub fn service_url() -> Option<&'static str> {
    option_env!("OPENIDEA_CLOUD_URL").map(str::trim).filter(|url| !url.is_empty()).or(DEVELOPMENT_SERVICE)
}

/// Who is signed in.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AccountProfile {
    pub id: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    /// Can't write reviews or replies.
    pub banned: bool,
    pub identities: Vec<AccountIdentity>,
}

/// An account at a sign-in provider.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AccountIdentity {
    pub provider: String,
    pub login: String,
}

/// A computer the account is signed in on.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AccountSession {
    pub id: String,
    pub device_name: String,
    /// Unix milliseconds, to the day.
    #[specta(type = specta_typescript::Number)]
    pub last_used_at: u64,
    /// This computer.
    pub current: bool,
}

#[derive(Deserialize)]
struct Sessions {
    sessions: Vec<AccountSession>,
}

/// The token, once read from the credential store.
enum Token {
    Unread,
    Read(Option<String>),
}

pub struct Account {
    service: Service,
    store: SecretFile,
    token: Mutex<Token>,
    news: tokio::sync::Mutex<News>,
}

impl Account {
    /// The account at the service `url`; `store` indexes its token in the credential store.
    pub fn new(url: &str, store: PathBuf) -> Self {
        Self {
            service: Service::new(url),
            store: SecretFile::new(store),
            token: Mutex::new(Token::Unread),
            news: Default::default(),
        }
    }

    fn token(&self) -> Option<String> {
        let mut token = self.token.lock();
        if matches!(*token, Token::Unread) {
            *token = Token::Read(self.store.get(TOKEN));
        }
        match &*token {
            Token::Read(token) => token.clone(),
            Token::Unread => None,
        }
    }

    fn keep(&self, value: String) {
        let mut token = self.token.lock();
        if let Err(e) = self.store.set(TOKEN, &value) {
            // Without a credential store the account stays signed in until the IDE quits.
            tracing::warn!("account: the session is not saved: {}", e.message);
            // An earlier session must not come back at the next start.
            self.store.delete(TOKEN);
        }
        *token = Token::Read(Some(value));
    }

    fn forget(&self) {
        let mut token = self.token.lock();
        self.store.delete(TOKEN);
        *token = Token::Read(None);
    }

    /// Forgets `used` when the service no longer accepts it, unless a newer session replaced it.
    fn expired(&self, used: &str) {
        let mut token = self.token.lock();
        if matches!(&*token, Token::Read(Some(current)) if current == used) {
            self.store.delete(TOKEN);
            *token = Token::Read(None);
        }
    }

    /// Whether a session is kept, which the service may have ended meanwhile.
    pub fn is_signed_in(&self) -> bool {
        self.token().is_some()
    }

    /// Sends a request of the signed-in user; `None` when nobody is, or not any more.
    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> IdeResult<Option<reqwest::Response>> {
        let Some(token) = self.token() else { return Ok(None) };
        match self.service.send(method, path, Some(&token), body).await {
            Ok(response) => Ok(Some(response)),
            Err(Refusal { status: Some(401), .. }) => {
                self.expired(&token);
                Ok(None)
            }
            Err(refusal) => Err(refusal.error),
        }
    }

    /// Signs in through the web browser, which `open` shows the sign-in page in.
    pub async fn sign_in(
        &self,
        device: &str,
        cancel: &CancellationToken,
        open: impl FnOnce(&str) -> IdeResult<()>,
    ) -> IdeResult<()> {
        let token = tokio::select! {
            token = sign_in::run(&self.service, device, open) => token?,
            () = cancel.cancelled() => return Err(ide_core::IdeError::cancelled()),
        };
        // Signing in again on this computer replaces its session.
        let previous = self.token();
        self.keep(token);
        *self.news.lock().await = News::default();
        if let Some(previous) = previous {
            self.end(&previous).await;
        }
        Ok(())
    }

    /// Ends `token`'s session at the service. It expires by itself should that fail.
    async fn end(&self, token: &str) {
        if let Err(refusal) = self.service.send(Method::DELETE, "/v1/sessions/current", Some(token), None).await
            && refusal.status != Some(401)
        {
            tracing::warn!("account: could not end the session: {}", refusal.error.message);
        }
    }

    /// Signs out on this computer, also when the service can't be reached.
    pub async fn sign_out(&self) {
        let token = self.token();
        self.forget();
        if let Some(token) = token {
            self.end(&token).await;
        }
    }

    pub async fn profile(&self) -> IdeResult<Option<AccountProfile>> {
        match self.send(Method::GET, "/v1/me", None).await? {
            Some(response) => service::camel_case(response).await.map(Some),
            None => Ok(None),
        }
    }

    pub async fn sessions(&self) -> IdeResult<Vec<AccountSession>> {
        match self.send(Method::GET, "/v1/sessions", None).await? {
            Some(response) => service::camel_case::<Sessions>(response).await.map(|list| list.sessions),
            None => Ok(Vec::new()),
        }
    }

    /// Signs another computer out.
    pub async fn revoke(&self, session: &str) -> IdeResult<()> {
        // It becomes part of the address.
        if session.is_empty() || !session.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) {
            return Err(ide_core::IdeError::invalid("not a session id"));
        }
        self.send(Method::DELETE, &format!("/v1/sessions/{session}"), None).await.map(drop)
    }

    /// Everything the service keeps about the account, as formatted JSON.
    pub async fn export(&self) -> IdeResult<String> {
        let response = self.send(Method::GET, "/v1/me/export", None).await?.ok_or_else(signed_out)?;
        let data: serde_json::Value = service::json(response).await?;
        serde_json::to_string_pretty(&data).map_err(|e| ide_core::IdeError::internal(e.to_string()))
    }

    /// Deletes the account with everything it wrote.
    pub async fn delete(&self) -> IdeResult<()> {
        self.send(Method::DELETE, "/v1/me", None).await?.ok_or_else(signed_out)?;
        self.forget();
        Ok(())
    }
}

fn signed_out() -> ide_core::IdeError {
    ide_core::IdeError::new(ide_core::error::ErrorKind::PermissionDenied, "You are signed out. Sign in again.")
}
