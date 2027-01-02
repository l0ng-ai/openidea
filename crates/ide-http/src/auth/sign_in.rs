//! `Authorization Code`: the user signs in on a page in their own web browser (RFC 8252), which
//! comes back with a code for the token endpoint.
//!
//! The project can be on another machine than the browser. So the window, on the user's computer,
//! opens the page and listens for the browser ([`crate::oauth::Callback`]); the PKCE verifier and
//! the client's secret stay here.

use super::config::{Pkce, SignIn, TokenRequest};
use crate::oauth;
use serde::{Deserialize, Serialize};
use specta::Type;

/// A sign-in for the window to do. It adds `redirect_uri` to `url`: the port may only be known there.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HttpSignIn {
    /// Tells the browser's answer from anything else that reaches the port, and names the sign-in
    /// in [`super::TokenStore::answer`].
    pub state: String,
    pub url: String,
    /// Where to listen; 0: any free port.
    pub port: u16,
    pub path: String,
    /// The configured address; `None`: that of the listener.
    pub redirect_uri: Option<String>,
}

/// What came of a sign-in.
#[derive(Clone, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum HttpSignInAnswer {
    /// The browser came back to `redirect_uri` with `query`.
    #[serde(rename_all = "camelCase")]
    Returned { redirect_uri: String, query: String },
    /// The window could not listen, or nobody signed in.
    #[serde(rename_all = "camelCase")]
    Failed { message: String },
}

/// A sign-in under way.
pub(super) struct Attempt {
    pub page: HttpSignIn,
    verifier: Option<String>,
}

/// What a sign-in gives the token endpoint. Holds secrets: no `Debug`.
pub(super) struct Granted {
    pub code: String,
    pub redirect_uri: String,
    pub verifier: Option<String>,
}

impl Attempt {
    pub fn new(request: &TokenRequest, sign_in: &SignIn) -> Result<Self, String> {
        let state = oauth::random();
        let own_or_random = |own: &Option<String>| own.clone().unwrap_or_else(oauth::random);
        let (verifier, challenge) = match &sign_in.pkce {
            Pkce::Off => (None, None),
            Pkce::Plain(own) => {
                let verifier = own_or_random(own);
                (Some(verifier.clone()), Some((verifier, "plain")))
            }
            Pkce::Sha256(own) => {
                let verifier = own_or_random(own);
                let challenge = oauth::challenge(&verifier);
                (Some(verifier), Some((challenge, "S256")))
            }
        };
        let mut url = sign_in.url.parse::<reqwest::Url>().map_err(|e| e.to_string())?;
        {
            let mut query = url.query_pairs_mut();
            query.append_pair("response_type", "code").append_pair("client_id", &request.client.id);
            if let Some(scope) = &request.scope {
                query.append_pair("scope", scope);
            }
            query.append_pair("state", &state);
            if let Some((challenge, method)) = &challenge {
                query.append_pair("code_challenge", challenge).append_pair("code_challenge_method", method);
            }
            query.extend_pairs(&sign_in.parameters);
        }
        let (port, path, redirect_uri) = match &sign_in.redirect {
            Some(redirect) => (redirect.port, redirect.path.clone(), Some(redirect.url.clone())),
            None => (0, "/callback".to_owned(), None),
        };
        Ok(Self { page: HttpSignIn { state, url: url.into(), port, path, redirect_uri }, verifier })
    }

    /// The code in the window's `answer`, or why there is none.
    pub fn finish(self, answer: HttpSignInAnswer) -> Result<Granted, String> {
        let (redirect_uri, query) = match answer {
            HttpSignInAnswer::Returned { redirect_uri, query } => (redirect_uri, query),
            HttpSignInAnswer::Failed { message } => return Err(message),
        };
        let mut url = reqwest::Url::parse("http://127.0.0.1/").map_err(|e| e.to_string())?;
        url.set_query(Some(&query));
        let value = |name: &str| {
            url.query_pairs().find(|(key, _)| key == name).map(|(_, v)| v.into_owned()).filter(|v| !v.is_empty())
        };
        if value("state").as_deref() != Some(&self.page.state) {
            return Err("the browser came back with the answer of another sign-in".into());
        }
        if let Some(error) = value("error") {
            let why = value("error_description").map(|text| format!(": {}", oauth::brief(&text))).unwrap_or_default();
            return Err(format!("the sign-in failed: {}{why}", oauth::brief(&error)));
        }
        let code = value("code").ok_or("the sign-in gave no authorization code")?;
        Ok(Granted { code, redirect_uri: self.page.redirect_uri.unwrap_or(redirect_uri), verifier: self.verifier })
    }
}
