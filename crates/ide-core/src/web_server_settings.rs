//! Settings › Tools › Web Server: sign-in and listener options of the web IDE server
//! (`openidea-server --web` and the server the desktop app starts).

use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct WebServerSettings {
    /// Sign-in username; `user` when empty.
    pub username: String,
    /// Sign-in password. Empty turns password sign-in off: only the access token
    /// (`?token=` links, the Bearer header) gets in.
    pub password: String,
    /// Fixed access token. Empty means a new random token for every start.
    pub token: String,
    /// Listen port; [`Self::DEFAULT_PORT`] when unset.
    pub port: Option<u16>,
    /// Bind address; [`Self::DEFAULT_HOST`] when unset.
    pub host: Option<String>,
}

impl WebServerSettings {
    pub const DEFAULT_USERNAME: &'static str = "user";
    pub const DEFAULT_PORT: u16 = 8080;
    /// Loopback only by default.
    pub const DEFAULT_HOST: &'static str = "127.0.0.1";

    /// The username and password the sign-in form accepts, `None` while no password is set.
    pub fn credentials(&self) -> Option<(String, String)> {
        if self.password.is_empty() {
            return None;
        }
        let username = if self.username.trim().is_empty() { Self::DEFAULT_USERNAME } else { self.username.trim() };
        Some((username.to_owned(), self.password.clone()))
    }

    pub fn port_or_default(&self) -> u16 {
        self.port.unwrap_or(Self::DEFAULT_PORT)
    }

    pub fn host_or_default(&self) -> &str {
        self.host.as_deref().map(str::trim).filter(|h| !h.is_empty()).unwrap_or(Self::DEFAULT_HOST)
    }
}

/// Whether the web server the desktop app started runs, and where it listens.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WebServerStatus {
    pub running: bool,
    /// Browser URL of the running server (without the access token).
    pub url: Option<String>,
    /// The last start failure.
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_sign_in_needs_a_password() {
        let mut s = WebServerSettings::default();
        assert_eq!(s.credentials(), None);
        s.password = "secret".into();
        assert_eq!(s.credentials(), Some(("user".into(), "secret".into())));
        s.username = " alice ".into();
        assert_eq!(s.credentials(), Some(("alice".into(), "secret".into())));
    }

    #[test]
    fn listener_defaults() {
        let mut s = WebServerSettings::default();
        assert_eq!((s.host_or_default(), s.port_or_default()), ("127.0.0.1", 8080));
        s.host = Some(" ".into());
        assert_eq!(s.host_or_default(), "127.0.0.1");
        s.host = Some("0.0.0.0".into());
        s.port = Some(9000);
        assert_eq!((s.host_or_default(), s.port_or_default()), ("0.0.0.0", 9000));
    }
}
