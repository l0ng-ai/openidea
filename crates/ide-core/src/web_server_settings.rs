//! Settings › Web Server: credentials and options for `openidea-server --web`.

use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct WebServerSettings {
    /// Web sign-in username. `user` by default.
    pub username: String,
    /// Web sign-in password. `user` by default.
    pub password: String,
    /// Fixed access token accepted in addition to sign-in (`?token=` links,
    /// Bearer header). Empty means the login form is the only way in.
    pub token: String,
}

impl Default for WebServerSettings {
    fn default() -> Self {
        Self { username: Self::DEFAULT_USERNAME.into(), password: Self::DEFAULT_PASSWORD.into(), token: String::new() }
    }
}

impl WebServerSettings {
    pub const DEFAULT_USERNAME: &'static str = "user";
    pub const DEFAULT_PASSWORD: &'static str = "user";

    pub fn username_or_default(&self) -> &str {
        if self.username.is_empty() { Self::DEFAULT_USERNAME } else { &self.username }
    }

    pub fn password_or_default(&self) -> &str {
        if self.password.is_empty() { Self::DEFAULT_PASSWORD } else { &self.password }
    }
}
