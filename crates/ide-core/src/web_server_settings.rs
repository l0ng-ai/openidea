//! Settings › Web Server: credentials and bind options for `openidea-server --web`.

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
    /// Listen port used when neither `--port`/`OPENIDEA_PORT` nor a CLI flag is given.
    pub port: Option<u16>,
    /// Bind address used when neither `--host`/`OPENIDEA_HOST` nor a CLI flag is given.
    pub host: Option<String>,
}

impl Default for WebServerSettings {
    fn default() -> Self {
        Self {
            username: Self::DEFAULT_USERNAME.into(),
            password: Self::DEFAULT_PASSWORD.into(),
            token: String::new(),
            port: None,
            host: None,
        }
    }
}

impl WebServerSettings {
    pub const DEFAULT_USERNAME: &'static str = "user";
    pub const DEFAULT_PASSWORD: &'static str = "user";
    /// The `--web` server's built-in listen port (when nothing configured one).
    pub const DEFAULT_PORT: u16 = 8787;
    /// The `--web` server's built-in bind address (loopback only by default).
    pub const DEFAULT_HOST: &'static str = "127.0.0.1";

    pub fn username_or_default(&self) -> &str {
        if self.username.is_empty() { Self::DEFAULT_USERNAME } else { &self.username }
    }

    pub fn password_or_default(&self) -> &str {
        if self.password.is_empty() { Self::DEFAULT_PASSWORD } else { &self.password }
    }

    pub fn port_or_default(&self) -> u16 {
        self.port.unwrap_or(Self::DEFAULT_PORT)
    }

    pub fn host_or_default(&self) -> &str {
        self.host.as_deref().unwrap_or(Self::DEFAULT_HOST)
    }

    /// Bind address with `OPENIDEA_HOST` overriding the setting, like `bin/server.rs`.
    /// Invalid values fall back to the setting (the standalone server owns validation).
    pub fn host_effective(&self) -> String {
        std::env::var("OPENIDEA_HOST")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| self.host_or_default().to_owned())
    }

    /// Listen port with `OPENIDEA_PORT` overriding the setting, like `bin/server.rs`.
    /// Unparseable values fall back to the setting (the standalone server owns validation).
    pub fn port_effective(&self) -> u16 {
        std::env::var("OPENIDEA_PORT")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .and_then(|v| v.trim().parse::<u16>().ok())
            .unwrap_or_else(|| self.port_or_default())
    }
}

/// Whether the embedded web IDE server runs, and where it listens.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WebServerStatus {
    /// Whether the server is running in this process.
    pub running: bool,
    /// Bind address of the running server, when it runs.
    pub host: Option<String>,
    /// Listen port of the running server, when it runs.
    pub port: Option<u16>,
    /// Browser URL of the running server, when it runs.
    pub url: Option<String>,
    /// The last start failure, shown in Settings › Tools › Web Server.
    pub error: Option<String>,
}
