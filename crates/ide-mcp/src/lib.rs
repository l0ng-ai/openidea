//! The IDE's MCP server: AI agents outside the IDE (Claude Code, Codex…) call
//! the IDE's built-in tools.
//!
//! - **Transport:** MCP Streamable HTTP (2025-06-18; 2025-03-26 and 2024-11-05
//!   clients too) on `127.0.0.1:<random port>` (or another address of
//!   [`ServerOptions`]), endpoint `/mcp`. A registry with dynamic tools offers
//!   list-change notifications over a GET event stream. Every request carries
//!   `Authorization: Bearer <token>` (random, per run); requests from another
//!   `Origin` or `Host` are refused (DNS rebinding).
//! - **Projects:** the `X-OpenIDEA-Project` header or the `?project=` query
//!   names a folder; the server picks the open project containing it, or the
//!   project the IDE serves it from without a window. A connection whose
//!   folder no project serves lists the tools a trusted project gets, and each
//!   call names its project with `projectPath`. `openidea/servesFolder`
//!   answers which project serves the connection's folder (`{"root": null}`
//!   for none).
//! - **Discovery:** `<app-data>/mcp/server.json` (`address`, `port`, `token`,
//!   `pid`, `version`; readable only by the user) while the server runs.
//! - **Stdio:** `<app exe> --mcp-stdio [--project <path>]` reads the discovery
//!   file and relays newline-delimited JSON-RPC to the server ([`stdio`]), so
//!   persisted client configurations hold no token. The desktop's bridge starts
//!   `openidea mcp serve` when no server runs.
//!
//! The tools themselves come from a [`ToolRegistry`] (the IDE host); this
//! crate knows nothing about plugins.

mod discovery;
mod launch;
mod protocol;
mod server;
pub mod stdio;

pub use discovery::{Discovery, discovery_path, kept_token, token_path};
pub use launch::ServerCommand;
pub use server::{McpServer, ServerOptions, local_address, new_token};
pub use tokio_util::sync::CancellationToken;

/// The latest MCP protocol version advertised by the built-in IDE server.
pub const PROTOCOL_VERSION: &str = protocol::LATEST;

use std::path::{Path, PathBuf};

/// The header naming the project a request is about (an absolute path).
pub const PROJECT_HEADER: &str = "x-openidea-project";
/// Header carrying the unguessable per-session capability nonce for sessions spawned by OpenIDEA.
pub const SESSION_NONCE_HEADER: &str = "x-openidea-mcp-nonce";
/// Environment variable passed to `--mcp-stdio` holding the per-session capability nonce.
pub const SESSION_NONCE_ENV: &str = "OPENIDEA_MCP_NONCE";
/// The command-line flag that runs the executable as the stdio bridge.
pub const SWARM_STDIO_FLAG: &str = "--swarm-mcp-stdio";
pub const STDIO_FLAG: &str = "--mcp-stdio";

/// Mints a fresh 256-bit OS CSPRNG hex capability nonce for a single live agent session.
pub fn mint_session_nonce() -> std::io::Result<String> {
    server::new_token()
}

/// A tool as `tools/list` shows it.
#[derive(Clone, Debug, PartialEq)]
pub struct Tool {
    pub name: String,
    pub description: String,
    /// A JSON Schema of the `arguments` object.
    pub input_schema: serde_json::Value,
    pub output_schema: Option<serde_json::Value>,
    /// Only reads (`annotations.readOnlyHint`).
    pub read_only: bool,
    /// May destroy data (`annotations.destructiveHint`).
    pub destructive: bool,
}

/// A failed `tools/call`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ToolCallError {
    /// No such tool for the project: a protocol error.
    UnknownTool(String),
    /// The tool ran and failed, or couldn't run: a result with `isError`.
    Failed(String),
}

/// A private MCP endpoint. Each bearer credential identifies a live member session.
pub trait SessionTools: Send + Sync + 'static {
    fn name(&self) -> &'static str;
    fn accepts(&self, credential: &str) -> bool;
    fn tools(&self) -> Vec<Tool>;
    fn call(
        &self,
        credential: &str,
        name: &str,
        arguments: serde_json::Value,
        cancel: CancellationToken,
    ) -> Result<String, ToolCallError>;
}

/// A stdio bridge with these variables connects only to its private loopback endpoint.
pub const SWARM_PORT_ENV: &str = "OPENIDEA_SWARM_MCP_PORT";
pub const SWARM_TOKEN_ENV: &str = "OPENIDEA_SWARM_MCP_TOKEN";

/// Where the tools come from (the IDE host). Calls block; the server runs
/// them off its async threads.
pub trait ToolRegistry: Send + Sync + 'static {
    /// Subscribe to tool-list invalidations. Static registries need no event stream.
    fn tool_changes(&self) -> Option<tokio::sync::watch::Receiver<()>> {
        None
    }

    /// Roots of the projects open in a window of the IDE that the server serves.
    fn projects(&self) -> Vec<PathBuf>;
    /// The root of the project the IDE serves `path` from without a window (a background
    /// project). `within` is the root of the innermost project of [`Self::projects`] that
    /// contains `path`, when one does: then only a root strictly inside it answers, and the
    /// open project keeps the path otherwise. Opens nothing: the first call for that root does.
    fn resolve(&self, _path: &Path, _within: Option<&Path>) -> Option<PathBuf> {
        None
    }
    /// Why no project serves the existing folder `path`, and what the client can do about it.
    fn refusal(&self, _path: &Path) -> String {
        "Ask the user to open it in OpenIDEA.".to_owned()
    }
    /// The tools callable for `project` (one of [`Self::projects`] or a root
    /// [`Self::resolve`] gave). `Err` says why there are none (an unsupported project).
    fn tools(&self, project: &Path) -> Result<Vec<Tool>, String>;
    /// Whether `project` has other trusted projects attached to its workspace.
    fn has_attached_projects(&self, _project: &Path) -> bool {
        false
    }
    /// Like [`Self::tools`], scoped to the live OpenIDEA agent session identified by
    /// `session_nonce` when the request came from one.
    fn tools_for_session(&self, project: &Path, _session_nonce: Option<&str>) -> Result<Vec<Tool>, String> {
        self.tools(project)
    }
    /// The tools listed on a connection whose project doesn't resolve (a folder no project
    /// serves, or no folder and not exactly one window): those a trusted project gets. Each
    /// call still resolves its project and refuses by that project's trust.
    fn tools_without_project(&self) -> Vec<Tool> {
        Vec::new()
    }
    /// Standalone tools exposed to an internal OpenIDEA session identified by `session_nonce`
    /// even when its working folder is not an open window or background project (e.g. a headless
    /// `--scheduler` run or `ChatOnly` automation calling `schedule_next_run`).
    fn tools_for_session_nonce(&self, _session_nonce: &str) -> Option<Vec<Tool>> {
        None
    }
    /// Handles a standalone tool call for `session_nonce` before project resolution when the tool
    /// does not require an open project window (`None` falls back to normal project routing).
    fn call_for_session_nonce(
        &self,
        _session_nonce: &str,
        _name: &str,
        _arguments: &str,
        _cancel: CancellationToken,
        _client: &str,
    ) -> Option<Result<String, ToolCallError>> {
        None
    }
    fn call_with_client(
        &self,
        project: &Path,
        name: &str,
        arguments: &str,
        cancel: CancellationToken,
        _client: &str,
    ) -> Result<String, ToolCallError> {
        self.call(project, name, arguments, cancel)
    }

    fn call_from(
        &self,
        project: &Path,
        name: &str,
        arguments: &str,
        cancel: CancellationToken,
        client: &str,
        _session_nonce: Option<&str>,
    ) -> Result<String, ToolCallError> {
        self.call_with_client(project, name, arguments, cancel, client)
    }

    /// Runs tool `name` with `arguments` (a JSON object, as text) for `project`.
    fn call(
        &self,
        project: &Path,
        name: &str,
        arguments: &str,
        cancel: CancellationToken,
    ) -> Result<String, ToolCallError>;
}

/// The URL of the server at `<address>:<port>` for `project`.
pub fn endpoint_url_at(address: std::net::IpAddr, port: u16, project: &Path) -> String {
    let at = std::net::SocketAddr::new(address, port);
    format!("http://{at}/mcp?project={}", encode_query(&project.to_string_lossy()))
}

/// The stdio bridge's command line for `project`: `exe --mcp-stdio --project <project>`.
pub fn stdio_command(exe: &Path, project: &Path) -> Vec<String> {
    vec![
        exe.to_string_lossy().into_owned(),
        STDIO_FLAG.to_owned(),
        "--project".to_owned(),
        project.to_string_lossy().into_owned(),
    ]
}

/// Whether `args` (the process's, program name first) ask for the stdio
/// bridge; then the project it is for (`--project <path>`, `None`: the
/// current directory).
pub fn stdio_request(args: &[String]) -> Option<Option<PathBuf>> {
    let rest = args.get(1..).unwrap_or_default();
    if !rest.iter().any(|a| a == STDIO_FLAG) {
        return None;
    }
    let project = rest
        .iter()
        .position(|a| a == "--project")
        .and_then(|i| rest.get(i + 1))
        .map(PathBuf::from)
        .or_else(|| rest.iter().find_map(|a| a.strip_prefix("--project=").map(PathBuf::from)));
    Some(project)
}

/// Characters escaped in a query value: everything but unreserved characters and `/`.
const QUERY: &percent_encoding::AsciiSet =
    &percent_encoding::NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'~').remove(b'/');

pub(crate) fn encode_query(value: &str) -> String {
    percent_encoding::utf8_percent_encode(value, QUERY).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_and_commands_name_the_project() {
        let url = endpoint_url_at(std::net::Ipv4Addr::LOCALHOST.into(), 4321, Path::new("/home/me/my app/项目"));
        assert_eq!(url, "http://127.0.0.1:4321/mcp?project=/home/me/my%20app/%E9%A1%B9%E7%9B%AE");
        let ip = |s: &str| s.parse::<std::net::IpAddr>().unwrap();
        assert_eq!(endpoint_url_at(ip("100.92.72.95"), 80, Path::new("/p")), "http://100.92.72.95:80/mcp?project=/p");
        assert_eq!(endpoint_url_at(ip("fd7a::1"), 80, Path::new("/p")), "http://[fd7a::1]:80/mcp?project=/p");
        assert_eq!(
            stdio_command(Path::new("/Applications/OpenIDEA.app/Contents/MacOS/openidea"), Path::new("/p")),
            ["/Applications/OpenIDEA.app/Contents/MacOS/openidea", "--mcp-stdio", "--project", "/p"]
        );
    }

    #[test]
    fn stdio_requests_are_recognized() {
        let args = |a: &[&str]| a.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        assert_eq!(stdio_request(&args(&["openidea"])), None);
        assert_eq!(stdio_request(&args(&["openidea", "/some/project"])), None);
        assert_eq!(stdio_request(&args(&["openidea", "--mcp-stdio"])), Some(None));
        assert_eq!(
            stdio_request(&args(&["openidea", "--mcp-stdio", "--project", "/p"])),
            Some(Some(PathBuf::from("/p")))
        );
        assert_eq!(stdio_request(&args(&["openidea", "--project=/q", "--mcp-stdio"])), Some(Some(PathBuf::from("/q"))));
    }
}
