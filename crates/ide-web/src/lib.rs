//! Web browsers, like IDEA's "Open In › Browser" and the editor's browser bar,
//! and the built-in loopback HTTP server (serving preview files and `/api/file`).
//!
//! [`WebServer`] is the single built-in server: it binds on `127.0.0.1` at the
//! configured port (default `63342`, falling back to consecutive ports), serves
//! `/api/file/<path>:<line>[:<column>]`, and serves project files read-only so
//! pages opened from the IDE load relative scripts, styles and ES modules the
//! way they would from a real server. Each served root has a port, and so an
//! origin, of its own, and its URLs start with a random token of its own, new
//! on every run. A file outside the project is served with what lies below its
//! folder, dot names left out, or alone when that folder is the home folder or
//! holds it. Requests whose `Host` is not the server itself are refused (DNS
//! rebinding). [`installed`] lists the browsers found on this machine and
//! [`open`] launches one, or the system default.

mod browsers;
pub mod file_api;
mod server;

pub use browsers::{Browser, BrowserTarget, OpenBrowserResult, installed, open, open_target};
pub use file_api::{DEFAULT_PORT, FileApiHandler, FileApiRequest, PORT_FALLBACK_RANGE, normalize_port};
pub use server::WebServer;
