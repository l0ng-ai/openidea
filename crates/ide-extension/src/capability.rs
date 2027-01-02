//! What a plugin may do beyond pure computation, and how risky each grant is.
//!
//! Capabilities are written as strings in the manifest (`project.read`,
//! `net:crates.io`, `process:cargo`) and stored the same way in the grant
//! ledger. The 0.1 permission names (`project-read`, …) parse as their 0.2
//! equivalents.

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use specta::Type;
use std::fmt;
use std::str::FromStr;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Capability {
    /// Read files inside the project root; the project root itself.
    ProjectRead,
    /// The focused editor's file, selection and text.
    EditorRead,
    /// Edit the focused editor (versioned edits).
    EditorWrite,
    /// Create and replace files inside the project root.
    ProjectWrite,
    /// Run arbitrary IDE actions and other plugins' commands.
    IdeCommands,
    /// Manage only its own project database sources and write their credentials.
    DatabaseSources,
    /// Read table metadata of connected project sources; never rows or credentials.
    DatabaseSchema,
    /// Execute SQL statements against connected project database sources.
    DatabaseQuery,
    VcsRead,
    VcsWrite,
    /// The Maven / Gradle dependency graph the IDE resolved.
    BuildRead,
    /// Run, debug, and reload Maven goals and projects through the IDE's Maven runner (API 1.23).
    BuildRun,
    /// Contribute Project Structure (roots, excluded folders, libraries, module JDKs) kept in
    /// memory and merged with the user's own (API 1.24).
    ProjectStructure,
    /// The plugin's own key-value store and data directory.
    Storage,
    /// The plugin's own secrets (kept in the client's OS keychain).
    Secrets,
    /// Workbench events (files, focus, VCS), not keystrokes.
    Events,
    /// Keystrokes and editor input events.
    InputEvents,
    /// The system clipboard, from the plugin's web views.
    Clipboard,
    /// Read the clipboard from commands and view actions the user ran (API 1.11).
    ClipboardRead,
    /// HTTPS (and loopback HTTP) to one host (`*.example.com` matches subdomains).
    Net(String),
    /// Ask the user when the first request goes to an HTTPS (or loopback) host
    /// the manifest does not list; each answer applies to one host. Plain
    /// HTTP elsewhere always needs `net.http:<host>`.
    NetAsk,
    /// The hosts of the `string` or `array` setting `key`, approved when the user
    /// applies its value in Settings (`net:setting:server`, `net.http:setting:server`).
    /// HTTPS (and loopback HTTP) unless `http`.
    NetSetting {
        http: bool,
        key: String,
    },
    /// Unencrypted HTTP to one host.
    NetHttp(String),
    /// A local socket or named pipe on the project machine.
    Ipc(String),
    /// Run one external program. Full code execution: never fine-grained.
    Process(String),
    /// Send a running language server (its name in the language definition) its own
    /// requests. The server reads and edits project files on the plugin's behalf.
    Lsp(String),
    /// Read files outside the project under one path.
    FsRead(String),
    /// Read files outside the project under the folder set in the `string` setting `key`,
    /// approved when the user applies its value in Settings (`fs.read:setting:uploadDir`).
    FsReadSetting(String),
    /// Write files outside the project under one path.
    FsWrite(String),
    /// Load the plugin's Java agent into the JVMs of Java run configurations. Never
    /// declared: it comes from `[[contributes.javaAgents]]`.
    JavaAgent,
    /// Intercept clicks on `http:`/`https:` links to one host (`*.example.com` matches subdomains).
    /// Never declared directly: it comes from `[[contributes.urlHandlers]]` (API 1.26).
    UrlHandle(String),
    /// Fork a recorded native agent session into a new task in the open project (API 1.18).
    Agents,
    /// Read usage limits reported by configured agents (API 1.24).
    AgentsLimits,
    /// Read stdout and stderr lines from Run and Debug consoles in trusted projects (API 1.21).
    RunOutput,
    /// Query running IDE language servers for symbol types, definitions, references and outlines (API 1.21).
    CodeSemantics,
    /// Call an API another plugin exposes (API 1.27). Never declared directly: it comes from
    /// `apis` in `[[depends]]`. Its risk is what that plugin's export says, not [`risk`](Self::risk).
    PluginApi(String),
    /// Ask a model the user configured in Settings to complete text, spending the user's
    /// quota and sending the prompt to the model service (API 1.28).
    AiComplete,
}

/// How a grant is presented (plan 4.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum Risk {
    /// Listed on the install page, one confirmation.
    Low,
    /// Listed separately with its purpose.
    Medium,
    /// Separate dialog: "equivalent to running arbitrary code on this machine".
    High,
}

impl Capability {
    pub fn risk(&self) -> Risk {
        match self {
            Self::ProjectRead
            | Self::EditorRead
            | Self::Storage
            | Self::Events
            | Self::VcsRead
            | Self::BuildRead
            | Self::CodeSemantics
            | Self::AgentsLimits => Risk::Low,
            Self::EditorWrite
            | Self::DatabaseSources
            | Self::DatabaseSchema
            | Self::VcsWrite
            | Self::Net(_)
            | Self::NetAsk
            | Self::NetSetting { .. }
            | Self::NetHttp(_)
            | Self::Secrets
            | Self::InputEvents
            | Self::Clipboard
            | Self::ClipboardRead
            | Self::UrlHandle(_)
            | Self::Agents
            | Self::RunOutput => Risk::Medium,
            // A trusted project's own files name the programs the IDE starts (its settings, its
            // build scripts), so writing them is running code.
            Self::ProjectWrite
            | Self::BuildRun
            // Libraries reach the run classpath: as much as editing the project's settings.
            | Self::ProjectStructure
            | Self::DatabaseQuery
            | Self::IdeCommands
            | Self::Ipc(_)
            | Self::Process(_)
            | Self::Lsp(_)
            | Self::FsRead(_)
            | Self::FsReadSetting(_)
            | Self::FsWrite(_)
            | Self::JavaAgent
            // Spending the user's model quota and sending prompts to a service.
            | Self::AiComplete
            // Whatever the other plugin does for its callers: unknown from here.
            | Self::PluginApi(_) => Risk::High,
        }
    }

    /// Low-risk capabilities that the one-time migration of the 0.1 "declared
    /// means granted" behaviour may grant automatically (plan 4.6).
    pub fn auto_migrates(&self) -> bool {
        self.risk() == Risk::Low
    }

    /// Short user-facing description for install and grant pages.
    pub fn describe(&self) -> String {
        match self {
            Self::ProjectRead => "Read files in the open project".into(),
            Self::EditorRead => "Read the focused editor's file and selection".into(),
            Self::EditorWrite => "Change text in the editor".into(),
            Self::ProjectWrite => "Create and change files in the open project".into(),
            Self::DatabaseSources => "Manage its own database sources and store their passwords in trusted projects".into(),
            Self::DatabaseSchema => "Read table structures of connected database sources in trusted projects, without rows or passwords".into(),
            Self::DatabaseQuery => "Execute SQL queries and statements on connected database sources in trusted projects".into(),
            Self::IdeCommands => "Run any IDE action or other plugins' commands as if you chose them, including running programs, committing and pushing".into(),
            Self::VcsRead => "Read version control state".into(),
            Self::VcsWrite => "Change version control state (commit, fetch, checkout)".into(),
            Self::BuildRead => "Read the project's resolved Maven and Gradle dependencies".into(),
            Self::BuildRun => "Run, debug, and reload Maven goals and projects through the IDE's Maven runner".into(),
            Self::ProjectStructure => "Change the project's source, test and excluded folders, libraries and module JDKs, in trusted projects".into(),
            Self::Storage => "Store its own data".into(),
            Self::Secrets => "Store secrets in the system keychain".into(),
            Self::Events => "Observe editor, filesystem and version control events".into(),
            Self::InputEvents => "Observe keystrokes and editor input".into(),
            Self::Clipboard => {
                "Copy to the clipboard from its commands, and read and write it from its web views".into()
            }
            Self::ClipboardRead => "Read the clipboard's text and images when you run one of its commands".into(),
            Self::Net(host) => format!("Connect to {host} (from the machine the project is on)"),
            Self::NetAsk => {
                "Ask to connect to a host that is not on the list the first time it tries; you allow or refuse each host, and can revoke the allowed ones"
                    .into()
            }
            Self::NetSetting { http, key } if *http => {
                format!("Connect to the host set in the `{key}` setting over unencrypted HTTP (from the machine the project is on)")
            }
            Self::NetSetting { http: _, key } => {
                format!("Connect to the host set in the `{key}` setting (from the machine the project is on)")
            }
            Self::NetHttp(host) => {
                format!("Connect to {host} over unencrypted HTTP (from the machine the project is on)")
            }
            Self::Ipc(path) => {
                format!("Connect to local socket {path} — equivalent to running arbitrary code on the project machine")
            }
            Self::Process(bin) => format!("Run {bin} — equivalent to running arbitrary code on this machine"),
            Self::Lsp(server) => {
                format!("Send requests to the {server} language server, which reads and changes the project's files")
            }
            Self::FsRead(path) => format!("Read files under {path}, outside the project"),
            Self::FsReadSetting(key) => {
                format!("Read files under the folder set in the `{key}` setting, outside the project")
            }
            Self::FsWrite(path) => format!("Change files under {path}, outside the project"),
            Self::JavaAgent => "Run code inside the Java applications you start".into(),
            Self::UrlHandle(host) => format!("Open {host} links you click inside the IDE instead of the browser"),
            Self::Agents => "Fork a recorded agent session into a new task in the open project".into(),
            Self::AgentsLimits => "Read usage limits reported by configured agents".into(),
            Self::RunOutput => "Read stdout and stderr output from Run and Debug consoles in trusted projects".into(),
            Self::CodeSemantics => {
                "Query language server symbol definitions, types, references and outlines in trusted projects".into()
            }
            Self::PluginApi(api) => format!("Use the {api} API of another plugin"),
            Self::AiComplete => "Ask the models configured in Settings to answer prompts, spending the user's quota and sending the prompt to the model service".into(),
        }
    }

    /// Whether `self`, granted, also covers `wanted` (`net:*.x.com` covers `net:a.x.com`).
    pub fn covers(&self, wanted: &Capability) -> bool {
        if self == wanted {
            return true;
        }
        match (self, wanted) {
            (Self::Ipc(pattern), Self::Ipc(path)) => ipc_matches(pattern, path),
            (Self::Net(pattern), Self::Net(host))
            | (Self::NetHttp(pattern), Self::NetHttp(host))
            | (Self::UrlHandle(pattern), Self::UrlHandle(host)) => host_matches(pattern, host),
            (Self::FsRead(base), Self::FsRead(path)) | (Self::FsWrite(base), Self::FsWrite(path)) => {
                !has_parent_segment(base)
                    && !has_parent_segment(path)
                    && std::path::Path::new(path).starts_with(std::path::Path::new(base))
            }
            _ => self == wanted,
        }
    }
}

/// Whether a segment of `path` is `..`, with either separator. Path scopes are compared as
/// written, so one that climbs would name a folder other than the one it appears to be under.
fn has_parent_segment(path: &str) -> bool {
    path.split(['/', '\\']).any(|segment| segment.trim_end_matches(' ') == "..")
}

/// Whether `path` is absolute on Unix or on Windows (`C:\…`, `C:/…`, `\\server\share`),
/// whatever the platform validating the manifest. A scope for another platform's paths
/// grants nothing locally: the sandbox only matches bases this platform calls absolute.
fn is_absolute_on_any_platform(path: &str) -> bool {
    let bytes = path.as_bytes();
    let drive =
        bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/');
    drive || path.starts_with('/') || path.starts_with("\\\\") || std::path::Path::new(path).is_absolute()
}

/// Validates a folder path from a `fs.read:setting:<key>` setting value:
/// absolute (or `~/…`), no `..` segments, and not a filesystem root (`/` or `C:\`).
pub fn valid_fs_setting_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("choose a folder path".into());
    }
    if !is_absolute_on_any_platform(trimmed) && !trimmed.starts_with('~') {
        return Err(format!("{trimmed:?}: use an absolute folder path (or ~/…)"));
    }
    if has_parent_segment(trimmed) {
        return Err(format!("{trimmed:?}: write the folder's path without `..`"));
    }
    if is_filesystem_root(trimmed) {
        return Err(format!("{trimmed:?}: covers a whole file system; choose a folder"));
    }
    Ok(trimmed.to_owned())
}

/// Whether `path` names an entire filesystem root (`/` or `C:\` / `C:/`), with either separator.
fn is_filesystem_root(path: &str) -> bool {
    let stripped = path.trim_end_matches(['/', '\\']);
    if stripped.is_empty() {
        return true;
    }
    let bytes = stripped.as_bytes();
    bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// `example.com` matches exactly; `*.example.com` matches any subdomain (not the apex).
pub fn host_matches(pattern: &str, host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    let pattern = pattern.to_ascii_lowercase();
    match pattern.strip_prefix("*.") {
        Some(suffix) => host.len() > suffix.len() + 1 && host.ends_with(&format!(".{suffix}")),
        None => host == pattern,
    }
}

/// Validates a manifest-style host (letters, digits and `-` labels, at most 253
/// bytes) and returns it lowercased. A `*` is never valid here — only a
/// `net:`/`net.http:` grant itself may carry the `*.` subdomain pattern, and a
/// host taken from a setting value never does.
pub fn manifest_host(host: &str) -> Result<String, String> {
    let valid = !host.is_empty()
        && host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty() && label.len() <= 63 && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
    valid.then(|| host.to_ascii_lowercase()).ok_or_else(|| "invalid host".into())
}

/// Validates a host pattern for `[[contributes.urlHandlers]]` and `url.handle:<host>`
/// (`example.com` or `*.example.com`, lowercased). Rejects bare wildcards and TLD-only wildcards.
pub fn valid_url_handler_host(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > 253 {
        return Err(format!("host pattern {raw:?} must be 1–253 bytes"));
    }
    if raw.bytes().any(|b| b.is_ascii_whitespace() || b.is_ascii_control()) {
        return Err(format!("host pattern {raw:?} must not contain whitespace or control characters"));
    }
    let host = raw.to_ascii_lowercase();
    let suffix = if let Some(rest) = host.strip_prefix("*.") {
        if rest.is_empty() || !rest.contains('.') {
            return Err(format!("wildcard host {raw:?} must specify a domain such as \"*.example.com\""));
        }
        rest
    } else {
        host.as_str()
    };
    if suffix.contains('*') {
        return Err(format!(
            "host pattern {raw:?}: '*' is only allowed as a leading subdomain wildcard (\"*.example.com\")"
        ));
    }
    if suffix.split('.').any(|label| {
        label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    }) {
        return Err(format!("host pattern {raw:?} is not a valid domain name"));
    }
    Ok(host)
}

/// Validates a socket path; a grant may use `*` in its last segment only.
pub fn validate_ipc_name(name: &str, pattern: bool) -> Result<(), String> {
    let pipe = name.starts_with(r"\\.\pipe\");
    let unix = name.starts_with('/')
        || name.starts_with("~/")
        || name.starts_with("$TMPDIR/")
        || name.starts_with("$XDG_RUNTIME_DIR/");
    let parts: Vec<_> = name.strip_prefix(r"\\.\pipe\").unwrap_or(name).split(if pipe { '\\' } else { '/' }).collect();
    if !(pipe || unix)
        || name.contains(['\0', '?'])
        || name.len() > 4096
        || parts.last().is_none_or(|p| p.is_empty())
        || parts.iter().any(|p| matches!(*p, "." | ".."))
        || parts[..parts.len().saturating_sub(1)].iter().any(|p| p.contains('*'))
        || (!pattern && name.contains('*'))
    {
        return Err(
            "ipc: use an absolute socket path or \\\\.\\pipe\\name; only the last grant segment may contain '*'".into(),
        );
    }
    Ok(())
}

/// Expands the three supported host-local prefixes; no shell is involved.
pub fn expand_ipc_name(name: &str) -> Result<String, String> {
    validate_ipc_name(name, true)?;
    for (prefix, key) in [("~/", "HOME"), ("$TMPDIR/", "TMPDIR"), ("$XDG_RUNTIME_DIR/", "XDG_RUNTIME_DIR")] {
        if let Some(rest) = name.strip_prefix(prefix) {
            let base = std::env::var(key).map_err(|_| format!("{key} is not set"))?;
            let expanded = format!("{}/{rest}", base.trim_end_matches('/'));
            validate_ipc_name(&expanded, true)?;
            return Ok(expanded);
        }
    }
    Ok(name.into())
}

fn ipc_matches(pattern: &str, name: &str) -> bool {
    let (Ok(pattern), Ok(name)) = (expand_ipc_name(pattern), expand_ipc_name(name)) else { return false };
    if validate_ipc_name(&name, false).is_err() {
        return false;
    }
    let separator = if pattern.starts_with(r"\\.\pipe\") { '\\' } else { '/' };
    let (Some((parent, pattern)), Some((other, name))) = (pattern.rsplit_once(separator), name.rsplit_once(separator))
    else {
        return false;
    };
    if parent != other {
        return false;
    }
    let mut rest = name;
    let mut pieces = pattern.split('*');
    let first = pieces.next().unwrap_or_default();
    let Some(tail) = rest.strip_prefix(first) else { return false };
    rest = tail;
    let pieces: Vec<_> = pieces.collect();
    if pieces.is_empty() {
        return rest.is_empty();
    }
    for (i, piece) in pieces.iter().enumerate() {
        if i + 1 == pieces.len() {
            return rest.ends_with(piece);
        }
        let Some(at) = rest.find(piece) else { return false };
        rest = &rest[at + piece.len()..];
    }
    true
}

impl fmt::Display for Capability {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ProjectRead => f.write_str("project.read"),
            Self::EditorRead => f.write_str("editor.read"),
            Self::EditorWrite => f.write_str("editor.write"),
            Self::ProjectWrite => f.write_str("project.write"),
            Self::IdeCommands => f.write_str("ide.commands"),
            Self::DatabaseSources => f.write_str("database.sources"),
            Self::DatabaseSchema => f.write_str("database.schema"),
            Self::DatabaseQuery => f.write_str("database.query"),
            Self::VcsRead => f.write_str("vcs.read"),
            Self::VcsWrite => f.write_str("vcs.write"),
            Self::BuildRead => f.write_str("build.read"),
            Self::BuildRun => f.write_str("build.run"),
            Self::ProjectStructure => f.write_str("project.structure"),
            Self::Storage => f.write_str("storage"),
            Self::Secrets => f.write_str("secrets"),
            Self::Events => f.write_str("events"),
            Self::InputEvents => f.write_str("events.input"),
            Self::Clipboard => f.write_str("clipboard"),
            Self::ClipboardRead => f.write_str("clipboard.read"),
            Self::Net(h) => write!(f, "net:{h}"),
            Self::NetAsk => f.write_str("net:ask"),
            Self::NetSetting { http, key } if *http => write!(f, "net.http:setting:{key}"),
            Self::NetSetting { http: _, key } => write!(f, "net:setting:{key}"),
            Self::NetHttp(h) => write!(f, "net.http:{h}"),
            Self::Ipc(p) => write!(f, "ipc:{p}"),
            Self::Process(b) => write!(f, "process:{b}"),
            Self::Lsp(s) => write!(f, "lsp:{s}"),
            Self::FsRead(p) => write!(f, "fs.read:{p}"),
            Self::FsReadSetting(key) => write!(f, "fs.read:setting:{key}"),
            Self::FsWrite(p) => write!(f, "fs.write:{p}"),
            Self::JavaAgent => f.write_str("java.agent"),
            Self::UrlHandle(h) => write!(f, "url.handle:{h}"),
            Self::Agents => f.write_str("agents"),
            Self::AgentsLimits => f.write_str("agents.limits"),
            Self::RunOutput => f.write_str("run.output"),
            Self::CodeSemantics => f.write_str("code.semantics"),
            Self::AiComplete => f.write_str("ai.complete"),
            Self::PluginApi(api) => write!(f, "plugin:{api}"),
        }
    }
}

impl FromStr for Capability {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, String> {
        let s = s.trim();
        if let Some((kind, arg)) = s.split_once(':') {
            let arg = arg.trim();
            if arg.is_empty() {
                return Err(format!("capability {s:?} needs a value after ':'"));
            }
            return match kind {
                "net" | "net.http" => {
                    if kind == "net" && arg == "ask" {
                        return Ok(Self::NetAsk);
                    }
                    // `net:setting:<key>` names the plugin's `string` or `array`
                    // setting the hosts come from; the same key rule as a settings schema.
                    if let Some(key) = arg.strip_prefix("setting:") {
                        let valid_key = !key.is_empty()
                            && key.len() <= 64
                            && key.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
                        return if valid_key {
                            Ok(Self::NetSetting { http: kind == "net.http", key: key.to_owned() })
                        } else {
                            Err(format!("invalid setting key in {s:?}"))
                        };
                    }
                    manifest_host(arg.strip_prefix("*.").unwrap_or(arg))
                        .map(|_| {
                            if kind == "net" {
                                Self::Net(arg.to_ascii_lowercase())
                            } else {
                                Self::NetHttp(arg.to_ascii_lowercase())
                            }
                        })
                        .map_err(|_| format!("invalid host in {s:?}"))
                }
                "ipc" => {
                    validate_ipc_name(arg, true)?;
                    Ok(Self::Ipc(arg.to_owned()))
                }
                "process" => {
                    if arg.contains(['/', '\\']) && !is_absolute_on_any_platform(arg) {
                        return Err(format!("{s:?}: use a program name or an absolute path"));
                    }
                    Ok(Self::Process(arg.to_owned()))
                }
                "lsp" => {
                    if arg.len() > 128 || arg.chars().any(|c| c.is_whitespace() || c.is_control() || c == ':') {
                        return Err(format!("{s:?}: use the server's name in its language definition"));
                    }
                    Ok(Self::Lsp(arg.to_owned()))
                }
                "fs.read" | "fs.write" => {
                    // `fs.read:setting:<key>` names the plugin's `string` setting the
                    // folder path comes from; the same key rule as `net:setting:<key>`.
                    if kind == "fs.read"
                        && let Some(key) = arg.strip_prefix("setting:")
                    {
                        let valid_key = !key.is_empty()
                            && key.len() <= 64
                            && key.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
                        return if valid_key {
                            Ok(Self::FsReadSetting(key.to_owned()))
                        } else {
                            Err(format!("invalid setting key in {s:?}"))
                        };
                    }
                    if !is_absolute_on_any_platform(arg) && !arg.starts_with('~') {
                        return Err(format!("{s:?}: use an absolute path (or ~/…)"));
                    }
                    if has_parent_segment(arg) {
                        return Err(format!("{s:?}: write the folder's path without `..`"));
                    }
                    Ok(if kind == "fs.read" { Self::FsRead(arg.to_owned()) } else { Self::FsWrite(arg.to_owned()) })
                }
                "url.handle" => {
                    valid_url_handler_host(arg).map(Self::UrlHandle).map_err(|_| format!("invalid host in {s:?}"))
                }
                "plugin" => {
                    let id = arg.split('.').all(|part| {
                        !part.is_empty()
                            && part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_".contains(&b))
                    });
                    if !id || !arg.contains('.') {
                        return Err(format!("{s:?}: use the API's id, \"<plugin id>.<name>\""));
                    }
                    Ok(Self::PluginApi(arg.to_owned()))
                }
                _ => Err(format!("unknown capability {s:?}")),
            };
        }
        Ok(match s {
            "project.read" | "project-read" => Self::ProjectRead,
            "editor.read" | "editor-read" => Self::EditorRead,
            "editor.write" | "editor-write" => Self::EditorWrite,
            "project.write" => Self::ProjectWrite,
            "ide.commands" => Self::IdeCommands,
            "database.sources" => Self::DatabaseSources,
            "database.schema" => Self::DatabaseSchema,
            "database.query" => Self::DatabaseQuery,
            "vcs.read" => Self::VcsRead,
            "vcs.write" => Self::VcsWrite,
            "build.read" => Self::BuildRead,
            "build.run" => Self::BuildRun,
            "project.structure" => Self::ProjectStructure,
            "storage" => Self::Storage,
            "secrets" => Self::Secrets,
            "events" => Self::Events,
            "events.input" => Self::InputEvents,
            "clipboard" => Self::Clipboard,
            "clipboard.read" => Self::ClipboardRead,
            "java.agent" => Self::JavaAgent,
            "agents" => Self::Agents,
            "agents.limits" => Self::AgentsLimits,
            "run.output" => Self::RunOutput,
            "code.semantics" => Self::CodeSemantics,
            "ai.complete" => Self::AiComplete,
            _ => return Err(format!("unknown capability {s:?}")),
        })
    }
}

impl Serialize for Capability {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Capability {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        String::deserialize(d)?.parse().map_err(serde::de::Error::custom)
    }
}

/// A capability as the UI shows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityInfo {
    /// `project.read`, `net:crates.io`, …
    pub id: String,
    pub risk: Risk,
    pub description: String,
    /// Declared under `optional`: the plugin runs without it.
    pub optional: bool,
    /// Currently granted.
    pub granted: bool,
    /// The plugin's own explanation (`[capabilities.reasons]`), shown below `description`.
    #[serde(default)]
    pub reason: Option<String>,
    /// `reason` translated by the plugin's `locales/<tag>.json`, by language tag.
    #[serde(default)]
    pub reason_locales: std::collections::BTreeMap<String, String>,
    /// The API a `plugin:<api>` capability gives access to.
    #[serde(default)]
    pub api: Option<CapabilityApi>,
}

/// An API another plugin exposes, as shown to the user who grants it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityApi {
    /// The name of the plugin exposing it.
    pub plugin: String,
    /// That plugin's words on what the API gives access to.
    pub description: String,
}

impl CapabilityInfo {
    pub fn new(cap: &Capability, optional: bool, granted: bool) -> Self {
        Self {
            id: cap.to_string(),
            risk: cap.risk(),
            description: cap.describe(),
            optional,
            granted,
            reason: None,
            reason_locales: Default::default(),
            api: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_prints() {
        for s in [
            "project.read",
            "editor.write",
            "project.write",
            "vcs.write",
            "build.read",
            "clipboard.read",
            "storage",
            "secrets",
            "events",
            "events.input",
            "net:crates.io",
            "net:*.github.com",
            "process:cargo",
            "lsp:phoxite",
            "lsp:rust-analyzer",
            "java.agent",
            "url.handle:slack.com",
            "url.handle:*.slack.com",
            "plugin:acme.orm.entities",
        ] {
            assert_eq!(s.parse::<Capability>().unwrap().to_string(), s);
        }
        // Absolute paths are the platform's.
        let (git, etc, out) = if cfg!(windows) {
            (r"process:C:\Program Files\Git\bin\git.exe", r"fs.read:C:\Windows", r"fs.write:C:\out")
        } else {
            ("process:/usr/bin/git", "fs.read:/etc", "fs.write:/out")
        };
        for s in [git, etc, out] {
            assert_eq!(s.parse::<Capability>().unwrap().to_string(), s);
        }
        assert_eq!("project-read".parse::<Capability>().unwrap(), Capability::ProjectRead);
        assert!("net:".parse::<Capability>().is_err());
        for bad in ["plugin:", "plugin:entities", "plugin:acme..x", "plugin:Acme.x", "plugin:acme.*"] {
            assert!(bad.parse::<Capability>().is_err(), "{bad}");
        }
        assert!("net:a b".parse::<Capability>().is_err());
        assert!("process:./evil".parse::<Capability>().is_err());
        assert!("lsp:".parse::<Capability>().is_err());
        assert!("lsp:a b".parse::<Capability>().is_err());
        assert!("lsp:phoxite:phoxite/laravel".parse::<Capability>().is_err());
        assert!("fs.read:rel".parse::<Capability>().is_err());
        assert!("fs.write:rel".parse::<Capability>().is_err());
        assert!("url.handle:".parse::<Capability>().is_err());
        assert!("url.handle:*".parse::<Capability>().is_err());
        assert!("url.handle:*.com".parse::<Capability>().is_err());
        assert!("url.handle:https://slack.com".parse::<Capability>().is_err());
        assert!("network".parse::<Capability>().is_err());
    }

    #[test]
    fn risk_levels() {
        assert_eq!(Capability::ProjectRead.risk(), Risk::Low);
        assert_eq!(Capability::Net("x".into()).risk(), Risk::Medium);
        assert_eq!(Capability::UrlHandle("slack.com".into()).risk(), Risk::Medium);
        assert!(!Capability::UrlHandle("slack.com".into()).auto_migrates());
        assert_eq!(Capability::InputEvents.risk(), Risk::Medium);
        assert_eq!("clipboard".parse::<Capability>().unwrap(), Capability::Clipboard);
        assert_eq!(Capability::Clipboard.risk(), Risk::Medium);
        // Reading is its own grant: neither clipboard capability covers the other.
        assert_eq!(Capability::ClipboardRead.risk(), Risk::Medium);
        assert!(!Capability::Clipboard.covers(&Capability::ClipboardRead));
        assert!(!Capability::ClipboardRead.covers(&Capability::Clipboard));
        assert_eq!(Capability::Process("cargo".into()).risk(), Risk::High);
        assert_eq!(Capability::Lsp("phoxite".into()).risk(), Risk::High);
        assert_eq!(Capability::BuildRead.risk(), Risk::Low);
        assert!(!Capability::Lsp("phoxite".into()).covers(&Capability::Lsp("intelephense".into())));
        assert!(Capability::Storage.auto_migrates() && !Capability::EditorWrite.auto_migrates());
        assert_eq!(Capability::JavaAgent.risk(), Risk::High);
        assert!(!Capability::JavaAgent.auto_migrates());
    }

    /// A trusted project's files name programs the IDE starts by itself: the git and language
    /// server executables in `.openidea/settings.toml`, its build scripts. Writing them is
    /// running code, and the install dialog says so.
    #[test]
    fn writing_project_files_is_a_high_risk_grant() {
        assert_eq!(Capability::ProjectWrite.risk(), Risk::High);
        assert!(!Capability::ProjectWrite.auto_migrates());
    }

    #[test]
    fn ai_complete_is_high_risk_and_requires_api28() {
        let cap: Capability = "ai.complete".parse().unwrap();
        assert_eq!(cap, Capability::AiComplete);
        assert_eq!(cap.to_string(), "ai.complete");
        assert_eq!(cap.risk(), Risk::High);
        assert!(!cap.auto_migrates());
        assert!(!Capability::ProjectRead.covers(&cap));
        for (api, valid) in [("^1.27", false), ("^1.28", true)] {
            let text = format!(
                "id='ai'\nname='AI'\nversion='1.0.0'\nengines.openidea='{api}'\n[capabilities]\nrequired=['ai.complete']"
            );
            assert_eq!(crate::Manifest::parse(&text).is_ok(), valid, "engines {api}");
        }
    }

    #[test]
    fn host_patterns() {
        assert!(host_matches("crates.io", "crates.io"));
        assert!(host_matches("crates.io", "CRATES.IO."));
        assert!(!host_matches("crates.io", "static.crates.io"));
        assert!(host_matches("*.github.com", "api.github.com"));
        assert!(!host_matches("*.github.com", "github.com"));
        assert!(!host_matches("*.github.com", "evilgithub.com"));
        let any_gh: Capability = "net:*.github.com".parse().unwrap();
        assert!(any_gh.covers(&"net:api.github.com".parse().unwrap()));
        let any_slack: Capability = "url.handle:*.slack.com".parse().unwrap();
        assert!(any_slack.covers(&"url.handle:app.slack.com".parse().unwrap()));
        assert!(!any_slack.covers(&"url.handle:slack.com".parse().unwrap()));
        assert!(Capability::FsRead("/etc".into()).covers(&Capability::FsRead("/etc/hosts".into())));
        assert!(!Capability::FsRead("/etc".into()).covers(&Capability::FsRead("/etcx".into())));
    }

    #[test]
    fn path_scopes_cannot_climb_out_of_a_folder() {
        for path in ["/srv/app/../../etc", "~/data/../.ssh", "~/data/..", r"C:\data\..\Users", "/srv/.. /etc"] {
            for kind in ["fs.read", "fs.write"] {
                assert!(format!("{kind}:{path}").parse::<Capability>().is_err(), "{kind}:{path}");
            }
        }
        assert!("fs.read:/srv/..app/a..b".parse::<Capability>().is_ok());
        // A scope that did not come from the parser is not covered either.
        let data = Capability::FsWrite("~/data".into());
        assert!(data.covers(&Capability::FsWrite("~/data/sub".into())));
        assert!(!data.covers(&Capability::FsWrite("~/data/../.ssh".into())));
        assert!(!Capability::FsWrite("~/data/..".into()).covers(&Capability::FsWrite("~/data/../x".into())));
    }

    #[test]
    fn path_scopes_of_every_platform_parse_everywhere() {
        for scope in [
            r"fs.read:C:\Program Files (x86)\IIS Express\config\applicationhost.config",
            "fs.read:C:/Users/Public",
            r"fs.write:\\server\share\out",
            "fs.read:/etc/hosts",
            "fs.read:~/.config",
            r"process:C:\Windows\System32\cmd.exe",
            "process:/usr/bin/git",
        ] {
            let parsed: Capability = scope.parse().unwrap_or_else(|e| panic!("{scope}: {e}"));
            assert_eq!(parsed.to_string(), scope);
        }
        for scope in
            ["fs.read:relative/dir", r"fs.read:C:relative", "fs.read:C:", r"process:bin\tool", "process:./tool"]
        {
            assert!(scope.parse::<Capability>().is_err(), "{scope}");
        }
    }
}

#[cfg(test)]
mod api14_tests {
    use super::*;
    #[test]
    fn http_grants_do_not_imply_https_and_socket_patterns_stay_in_one_directory() {
        let http: Capability = "net.http:*.example.com".parse().unwrap();
        assert_eq!(http.to_string(), "net.http:*.example.com");
        assert_eq!(http.risk(), Risk::Medium);
        assert!(http.describe().contains("unencrypted"));
        assert!(http.covers(&"net.http:a.example.com".parse().unwrap()));
        assert!(!http.covers(&"net:a.example.com".parse().unwrap()));
        assert!(!"net:*.example.com".parse::<Capability>().unwrap().covers(&"net.http:a.example.com".parse().unwrap()));
        let socket: Capability = "ipc:/tmp/discord-ipc-*-socket".parse().unwrap();
        assert_eq!(socket.risk(), Risk::High);
        assert!(socket.covers(&Capability::Ipc("/tmp/discord-ipc-42-socket".into())));
        assert!(!socket.covers(&Capability::Ipc("/tmp/discord-ipc-dir/evil-socket".into())));
        assert!(!socket.covers(&Capability::Ipc("/tmp/../tmp/discord-ipc-42-socket".into())));
        assert_eq!("ipc:$TMPDIR/discord-ipc-*".parse::<Capability>().unwrap().to_string(), "ipc:$TMPDIR/discord-ipc-*");
        assert!(
            r"ipc:\\.\pipe\discord-*"
                .parse::<Capability>()
                .unwrap()
                .covers(&Capability::Ipc(r"\\.\pipe\discord-0".into()))
        );
        for invalid in
            ["ipc:relative", "ipc:/tmp/*/socket", "ipc:/tmp/../socket", "ipc:/tmp/", "ipc:/tmp/socket?", "net.http:a b"]
        {
            assert!(invalid.parse::<Capability>().is_err(), "{invalid}");
        }
    }
}

#[cfg(test)]
mod command_tests {
    use super::*;
    #[test]
    fn ide_commands_is_explicit_and_high_risk() {
        let cap: Capability = "ide.commands".parse().unwrap();
        assert_eq!(cap, Capability::IdeCommands);
        assert_eq!(cap.to_string(), "ide.commands");
        assert_eq!(cap.risk(), Risk::High);
        assert!(!cap.auto_migrates());
        assert!(!Capability::VcsWrite.covers(&cap));
        assert!(!Capability::Process("git".into()).covers(&cap));
    }
}

#[cfg(test)]
mod net_ask_tests {
    use super::*;
    #[test]
    fn net_ask_is_its_own_medium_risk_grant_covering_no_host() {
        let cap: Capability = "net:ask".parse().unwrap();
        assert_eq!(cap, Capability::NetAsk);
        assert_eq!(cap.to_string(), "net:ask");
        assert_eq!(cap.risk(), Risk::Medium);
        assert!(!cap.auto_migrates());
        // It asks; it does not itself connect anywhere or pre-approve a host.
        assert!(!cap.covers(&"net:api.example.com".parse().unwrap()));
        assert!(!cap.covers(&Capability::NetHttp("example.com".into())));
        assert!(!"net:api.example.com".parse::<Capability>().unwrap().covers(&cap));
        assert_ne!("net:ask.com".parse::<Capability>().unwrap(), Capability::NetAsk);
        assert!("net:ask".parse::<Capability>().unwrap().describe().contains("host"));
    }
}

#[cfg(test)]
mod net_setting_tests {
    use super::*;

    /// `net:setting:<key>` names a settings key instead of a host: the host
    /// comes from the setting's value and is approved when the user sets it
    /// (#3809).
    #[test]
    fn setting_derived_grants_parse_and_print() {
        for s in ["net:setting:server", "net.http:setting:server"] {
            let cap: Capability = s.parse().unwrap();
            assert_eq!(cap.to_string(), s, "{s}");
            assert_eq!(cap.risk(), Risk::Medium, "{s}");
        }
        assert_eq!(
            "net:setting:server".parse::<Capability>().unwrap(),
            Capability::NetSetting { http: false, key: "server".into() }
        );
        assert_eq!(
            "net.http:setting:server".parse::<Capability>().unwrap(),
            Capability::NetSetting { http: true, key: "server".into() }
        );
        assert!(!"net:setting:server".parse::<Capability>().unwrap().auto_migrates());
        let derived = "net:setting:server".parse::<Capability>().unwrap();
        assert!(derived.describe().contains("`server`"));
        assert!("net.http:setting:server".parse::<Capability>().unwrap().describe().contains("unencrypted"));
    }

    #[test]
    fn setting_derived_grants_stay_strict() {
        for s in ["net:setting:", "net:setting:a b", "net:setting:a:b", "net.http:setting:"] {
            assert!(s.parse::<Capability>().is_err(), "{s}");
        }
    }

    /// The derivation covers nothing by itself: a literal-host grant and a
    /// setting-derived grant are different grants, and the host materializes
    /// only after the user approves the setting's value.
    #[test]
    fn derived_grants_do_not_cover_literal_hosts() {
        let derived: Capability = "net:setting:server".parse().unwrap();
        let literal: Capability = "net:gitlab.intranet.example".parse().unwrap();
        assert!(!derived.covers(&literal));
        assert!(!literal.covers(&derived));
        assert!(!derived.covers(&"net.http:gitlab.intranet.example".parse().unwrap()));
        assert!(!derived.covers(&"net:setting:other".parse().unwrap()));
    }

    #[test]
    fn fs_read_setting_grants_parse_print_and_stay_strict() {
        let cap: Capability = "fs.read:setting:uploadDir".parse().unwrap();
        assert_eq!(cap, Capability::FsReadSetting("uploadDir".into()));
        assert_eq!(cap.to_string(), "fs.read:setting:uploadDir");
        assert_eq!(cap.risk(), Risk::High);
        assert!(!cap.auto_migrates());
        assert!(cap.describe().contains("`uploadDir`"));

        let literal: Capability = "fs.read:/tmp/uploads".parse().unwrap();
        assert!(!cap.covers(&literal));
        assert!(!literal.covers(&cap));
        assert!(!cap.covers(&"fs.read:setting:other".parse().unwrap()));
        assert!(cap.covers(&cap));

        for bad in ["fs.read:setting:", "fs.read:setting:a b", "fs.read:setting:a:b", "fs.write:setting:uploadDir"] {
            assert!(bad.parse::<Capability>().is_err(), "{bad}");
        }

        assert_eq!(valid_fs_setting_path(" ~/Downloads ").unwrap(), "~/Downloads");
        assert_eq!(valid_fs_setting_path("D:\\test-uploads").unwrap(), "D:\\test-uploads");
        assert_eq!(valid_fs_setting_path("/Users/me/work").unwrap(), "/Users/me/work");
        for bad in ["", "relative/path", "/", "\\", "C:\\", "C:/", "/tmp/../etc", "D:\\data\\..\\secret"] {
            assert!(valid_fs_setting_path(bad).is_err(), "{bad}");
        }
    }

    /// The host of a setting value passes the same rules as a manifest host,
    /// and a `*` is refused (`net:*` stays impossible).
    #[test]
    fn value_hosts_follow_the_manifest_host_rules() {
        assert_eq!(manifest_host("GitLab.Intranet.Example").unwrap(), "gitlab.intranet.example");
        for bad in
            ["", "*", "*.example.com", "a b", "under_score.example", "gitlab.intranet.example.", &"a".repeat(254)]
        {
            assert!(manifest_host(bad).is_err(), "{bad}");
        }
        let long = ["a".repeat(61), "b".repeat(61), "c".repeat(61), "d".repeat(61)].join(".");
        assert_eq!(long.len(), 247);
        assert!(manifest_host(&long).is_ok());
        assert!(
            manifest_host(&["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(63)].join(".")).is_err(),
            "over 253 bytes"
        );
        assert!(manifest_host(&"a".repeat(64)).is_err(), "over 63 bytes per label");
        // Pattern grants keep working: only a value (and a bare host) refuses `*`.
        assert!("net:*.github.com".parse::<Capability>().is_ok());
    }
}

#[cfg(test)]
mod database_tests {
    use super::*;
    #[test]
    fn database_schema_is_a_separate_medium_risk_grant_requiring_api20() {
        let cap: Capability = "database.schema".parse().unwrap();
        assert_eq!(cap, Capability::DatabaseSchema);
        assert_eq!(cap.to_string(), "database.schema");
        assert_eq!(cap.risk(), Risk::Medium);
        assert!(!cap.auto_migrates());
        for other in [Capability::ProjectRead, Capability::DatabaseSources] {
            assert!(!other.covers(&cap));
        }
        for (api, valid) in [("^1.19", false), ("^1.20", true)] {
            let text = format!(
                "id='schema'\nname='Schema'\nversion='1.0.0'\nengines.openidea='{api}'\n[capabilities]\nrequired=['database.schema']"
            );
            assert_eq!(crate::Manifest::parse(&text).is_ok(), valid);
        }
    }
    #[test]
    fn database_query_is_a_separate_high_risk_grant_requiring_api21() {
        let cap: Capability = "database.query".parse().unwrap();
        assert_eq!(cap, Capability::DatabaseQuery);
        assert_eq!(cap.to_string(), "database.query");
        assert_eq!(cap.risk(), Risk::High);
        assert!(!cap.auto_migrates());
        for other in [Capability::ProjectRead, Capability::DatabaseSources, Capability::DatabaseSchema] {
            assert!(!other.covers(&cap));
        }
        for (api, valid) in [("^1.20", false), ("^1.21", true)] {
            let text = format!(
                "id='query'\nname='Query'\nversion='1.0.0'\nengines.openidea='{api}'\n[capabilities]\nrequired=['database.query']"
            );
            assert_eq!(crate::Manifest::parse(&text).is_ok(), valid);
        }
    }
    #[test]
    fn database_sources_is_a_medium_risk_exact_grant_requiring_api4() {
        let cap: Capability = "database.sources".parse().unwrap();
        assert_eq!(cap, Capability::DatabaseSources);
        assert_eq!(cap.to_string(), "database.sources");
        assert_eq!(cap.risk(), Risk::Medium);
        assert!(!cap.auto_migrates());
        assert!(!Capability::ProjectRead.covers(&cap));
        assert!(!Capability::ProjectWrite.covers(&cap));
        for (api, valid) in [("^1.3", false), ("^1.4", true)] {
            let text = format!(
                "id='db-test'\nname='DB'\nversion='1.0.0'\nengines.openidea='{api}'\n[capabilities]\nrequired=['database.sources']"
            );
            assert_eq!(crate::Manifest::parse(&text).is_ok(), valid);
        }
    }
    #[test]
    fn build_run_is_high_risk_and_requires_api23() {
        let cap: Capability = "build.run".parse().unwrap();
        assert_eq!(cap, Capability::BuildRun);
        assert_eq!(cap.to_string(), "build.run");
        assert_eq!(cap.risk(), Risk::High);
        assert!(!cap.auto_migrates());
        assert!(!Capability::BuildRead.covers(&cap));
        for (api, valid) in [("^1.22", false), ("^1.23", true)] {
            let text = format!(
                "id='mh'\nname='MH'\nversion='1.0.0'\nengines.openidea='{api}'\n[capabilities]\nrequired=['build.run']"
            );
            assert_eq!(crate::Manifest::parse(&text).is_ok(), valid);
        }
    }
    #[test]
    fn project_structure_is_high_risk_and_requires_api24() {
        let cap: Capability = "project.structure".parse().unwrap();
        assert_eq!(cap, Capability::ProjectStructure);
        assert_eq!(cap.to_string(), "project.structure");
        assert_eq!(cap.risk(), Risk::High);
        assert!(!Capability::ProjectWrite.covers(&cap) && !Capability::ProjectRead.covers(&cap));
        for (api, valid) in [("^1.23", false), ("^1.24", true)] {
            let text = format!(
                "id='ps'\nname='PS'\nversion='1.0.0'\nengines.openidea='{api}'\n[capabilities]\nrequired=['project.structure']"
            );
            assert_eq!(crate::Manifest::parse(&text).is_ok(), valid);
        }
    }
}
