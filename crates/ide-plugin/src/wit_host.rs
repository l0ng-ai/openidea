//! The host side of the `openidea:plugin@1.0.0` world: bindings, resource
//! types and the implementation of every import. Capabilities are checked
//! here; a missing one returns `error::denied` (the plugin can degrade).

use crate::runtime::{MAX_TITLE, SettingsTarget, StoreData, clip};
use crate::sandbox;
use crate::types::{
    EditorContext, EventKind, HostError, HttpRequest, NotificationLevel, PickItem, ProcessChunk, ProcessCommand,
    Prompt, StatusItem, net_capability,
};
use ide_core::ipc_path::to_ipc;
use ide_extension::Capability;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use wasmtime::component::Resource;

pub(crate) mod bindings {
    wasmtime::component::bindgen!({
        world: "plugin",
        path: "../../wit",
        imports: { default: trappable },
        with: {
            "openidea:plugin/workspace.project": super::ProjectRes,
            "openidea:plugin/editor.text-editor": super::EditorRes,
            "openidea:plugin/invocation.invocation": super::InvocationRes,
            "openidea:plugin/tasks.task": super::TaskRes,
            "openidea:plugin/process.child": super::ChildRes,
            "openidea:plugin/ipc.connection": super::ConnectionRes,
            "openidea:plugin/net.websocket": super::WebSocketRes,
            "openidea:plugin/net.response-stream": super::ResponseStreamRes,
            "openidea:plugin/auth.loopback": super::LoopbackRes,
        },
    });
}

/// The optional `syntax-provider` export, bound on its own when present.
pub(crate) mod syntax_bindings {
    wasmtime::component::bindgen!({
        world: "plugin-syntax",
        path: "../../wit",
        imports: { default: trappable },
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/log": super::bindings::openidea::plugin::log,
            "openidea:plugin/ui": super::bindings::openidea::plugin::ui,
            "openidea:plugin/storage": super::bindings::openidea::plugin::storage,
            "openidea:plugin/workspace": super::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": super::bindings::openidea::plugin::editor,
            "openidea:plugin/decorations": super::bindings::openidea::plugin::decorations,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
            "openidea:plugin/vcs": super::bindings::openidea::plugin::vcs,
            "openidea:plugin/build": super::bindings::openidea::plugin::build,
            "openidea:plugin/commit": super::bindings::openidea::plugin::commit,
            "openidea:plugin/events": super::bindings::openidea::plugin::events,
            "openidea:plugin/tasks": super::bindings::openidea::plugin::tasks,
            "openidea:plugin/diagnostics": super::bindings::openidea::plugin::diagnostics,
            "openidea:plugin/net": super::bindings::openidea::plugin::net,
            "openidea:plugin/secrets": super::bindings::openidea::plugin::secrets,
            "openidea:plugin/run": super::bindings::openidea::plugin::run,
            "openidea:plugin/process": super::bindings::openidea::plugin::process,
            "openidea:plugin/output": super::bindings::openidea::plugin::output,
            "openidea:plugin/auth": super::bindings::openidea::plugin::auth,
            "openidea:plugin/command-runner": super::bindings::openidea::plugin::command_runner,
            "openidea:plugin/language-servers": super::bindings::openidea::plugin::language_servers,
            "openidea:plugin/ipc": super::bindings::openidea::plugin::ipc,
            "openidea:plugin/fs": super::bindings::openidea::plugin::fs,
            "openidea:plugin/views": super::bindings::openidea::plugin::views,
            "openidea:plugin/settings": super::bindings::openidea::plugin::settings,
            "openidea:plugin/database": super::bindings::openidea::plugin::database,
            "openidea:plugin/mcp": super::bindings::openidea::plugin::mcp,
            "openidea:plugin/extensions": super::bindings::openidea::plugin::extensions,
        },
    });
}

/// The optional `hover-actions` export, bound on its own when present.
pub(crate) mod hover_actions_bindings {
    wasmtime::component::bindgen!({
        world: "plugin-hover-actions",
        path: "../../wit",
        imports: { default: trappable },
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/log": super::bindings::openidea::plugin::log,
            "openidea:plugin/ui": super::bindings::openidea::plugin::ui,
            "openidea:plugin/storage": super::bindings::openidea::plugin::storage,
            "openidea:plugin/workspace": super::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": super::bindings::openidea::plugin::editor,
            "openidea:plugin/decorations": super::bindings::openidea::plugin::decorations,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
            "openidea:plugin/vcs": super::bindings::openidea::plugin::vcs,
            "openidea:plugin/build": super::bindings::openidea::plugin::build,
            "openidea:plugin/commit": super::bindings::openidea::plugin::commit,
            "openidea:plugin/events": super::bindings::openidea::plugin::events,
            "openidea:plugin/tasks": super::bindings::openidea::plugin::tasks,
            "openidea:plugin/diagnostics": super::bindings::openidea::plugin::diagnostics,
            "openidea:plugin/net": super::bindings::openidea::plugin::net,
            "openidea:plugin/secrets": super::bindings::openidea::plugin::secrets,
            "openidea:plugin/run": super::bindings::openidea::plugin::run,
            "openidea:plugin/process": super::bindings::openidea::plugin::process,
            "openidea:plugin/output": super::bindings::openidea::plugin::output,
            "openidea:plugin/auth": super::bindings::openidea::plugin::auth,
            "openidea:plugin/command-runner": super::bindings::openidea::plugin::command_runner,
            "openidea:plugin/language-servers": super::bindings::openidea::plugin::language_servers,
            "openidea:plugin/ipc": super::bindings::openidea::plugin::ipc,
            "openidea:plugin/fs": super::bindings::openidea::plugin::fs,
            "openidea:plugin/views": super::bindings::openidea::plugin::views,
            "openidea:plugin/settings": super::bindings::openidea::plugin::settings,
            "openidea:plugin/database": super::bindings::openidea::plugin::database,
            "openidea:plugin/mcp": super::bindings::openidea::plugin::mcp,
            "openidea:plugin/extensions": super::bindings::openidea::plugin::extensions,
        },
    });
}

/// The optional `completion-list-provider` export (API 1.16), bound on its own when present.
pub(crate) mod completion_list_bindings {
    wasmtime::component::bindgen!({
        world: "plugin-completion-list",
        path: "../../wit",
        imports: { default: trappable },
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/log": super::bindings::openidea::plugin::log,
            "openidea:plugin/ui": super::bindings::openidea::plugin::ui,
            "openidea:plugin/storage": super::bindings::openidea::plugin::storage,
            "openidea:plugin/workspace": super::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": super::bindings::openidea::plugin::editor,
            "openidea:plugin/decorations": super::bindings::openidea::plugin::decorations,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
            "openidea:plugin/vcs": super::bindings::openidea::plugin::vcs,
            "openidea:plugin/build": super::bindings::openidea::plugin::build,
            "openidea:plugin/commit": super::bindings::openidea::plugin::commit,
            "openidea:plugin/events": super::bindings::openidea::plugin::events,
            "openidea:plugin/tasks": super::bindings::openidea::plugin::tasks,
            "openidea:plugin/diagnostics": super::bindings::openidea::plugin::diagnostics,
            "openidea:plugin/net": super::bindings::openidea::plugin::net,
            "openidea:plugin/secrets": super::bindings::openidea::plugin::secrets,
            "openidea:plugin/run": super::bindings::openidea::plugin::run,
            "openidea:plugin/process": super::bindings::openidea::plugin::process,
            "openidea:plugin/output": super::bindings::openidea::plugin::output,
            "openidea:plugin/auth": super::bindings::openidea::plugin::auth,
            "openidea:plugin/command-runner": super::bindings::openidea::plugin::command_runner,
            "openidea:plugin/language-servers": super::bindings::openidea::plugin::language_servers,
            "openidea:plugin/ipc": super::bindings::openidea::plugin::ipc,
            "openidea:plugin/fs": super::bindings::openidea::plugin::fs,
            "openidea:plugin/views": super::bindings::openidea::plugin::views,
            "openidea:plugin/settings": super::bindings::openidea::plugin::settings,
            "openidea:plugin/database": super::bindings::openidea::plugin::database,
            "openidea:plugin/mcp": super::bindings::openidea::plugin::mcp,
            "openidea:plugin/extensions": super::bindings::openidea::plugin::extensions,
        },
    });
}

/// The optional `completion-resolve-provider` export (API 1.21), bound on its own when present.
pub(crate) mod completion_resolve_bindings {
    wasmtime::component::bindgen!({
        world: "plugin-completion-resolve",
        path: "../../wit",
        imports: { default: trappable },
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/log": super::bindings::openidea::plugin::log,
            "openidea:plugin/ui": super::bindings::openidea::plugin::ui,
            "openidea:plugin/storage": super::bindings::openidea::plugin::storage,
            "openidea:plugin/workspace": super::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": super::bindings::openidea::plugin::editor,
            "openidea:plugin/decorations": super::bindings::openidea::plugin::decorations,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
            "openidea:plugin/vcs": super::bindings::openidea::plugin::vcs,
            "openidea:plugin/build": super::bindings::openidea::plugin::build,
            "openidea:plugin/commit": super::bindings::openidea::plugin::commit,
            "openidea:plugin/events": super::bindings::openidea::plugin::events,
            "openidea:plugin/tasks": super::bindings::openidea::plugin::tasks,
            "openidea:plugin/diagnostics": super::bindings::openidea::plugin::diagnostics,
            "openidea:plugin/net": super::bindings::openidea::plugin::net,
            "openidea:plugin/secrets": super::bindings::openidea::plugin::secrets,
            "openidea:plugin/run": super::bindings::openidea::plugin::run,
            "openidea:plugin/process": super::bindings::openidea::plugin::process,
            "openidea:plugin/output": super::bindings::openidea::plugin::output,
            "openidea:plugin/auth": super::bindings::openidea::plugin::auth,
            "openidea:plugin/command-runner": super::bindings::openidea::plugin::command_runner,
            "openidea:plugin/language-servers": super::bindings::openidea::plugin::language_servers,
            "openidea:plugin/ipc": super::bindings::openidea::plugin::ipc,
            "openidea:plugin/fs": super::bindings::openidea::plugin::fs,
            "openidea:plugin/views": super::bindings::openidea::plugin::views,
            "openidea:plugin/settings": super::bindings::openidea::plugin::settings,
            "openidea:plugin/database": super::bindings::openidea::plugin::database,
            "openidea:plugin/mcp": super::bindings::openidea::plugin::mcp,
            "openidea:plugin/extensions": super::bindings::openidea::plugin::extensions,
        },
    });
}

/// The optional `rename-provider` export (API 1.21), bound on its own when present.
pub(crate) mod rename_bindings {
    wasmtime::component::bindgen!({
        world: "plugin-rename",
        path: "../../wit",
        imports: { default: trappable },
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/log": super::bindings::openidea::plugin::log,
            "openidea:plugin/ui": super::bindings::openidea::plugin::ui,
            "openidea:plugin/storage": super::bindings::openidea::plugin::storage,
            "openidea:plugin/workspace": super::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": super::bindings::openidea::plugin::editor,
            "openidea:plugin/decorations": super::bindings::openidea::plugin::decorations,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
            "openidea:plugin/vcs": super::bindings::openidea::plugin::vcs,
            "openidea:plugin/build": super::bindings::openidea::plugin::build,
            "openidea:plugin/commit": super::bindings::openidea::plugin::commit,
            "openidea:plugin/events": super::bindings::openidea::plugin::events,
            "openidea:plugin/tasks": super::bindings::openidea::plugin::tasks,
            "openidea:plugin/diagnostics": super::bindings::openidea::plugin::diagnostics,
            "openidea:plugin/net": super::bindings::openidea::plugin::net,
            "openidea:plugin/secrets": super::bindings::openidea::plugin::secrets,
            "openidea:plugin/run": super::bindings::openidea::plugin::run,
            "openidea:plugin/process": super::bindings::openidea::plugin::process,
            "openidea:plugin/output": super::bindings::openidea::plugin::output,
            "openidea:plugin/auth": super::bindings::openidea::plugin::auth,
            "openidea:plugin/command-runner": super::bindings::openidea::plugin::command_runner,
            "openidea:plugin/language-servers": super::bindings::openidea::plugin::language_servers,
            "openidea:plugin/ipc": super::bindings::openidea::plugin::ipc,
            "openidea:plugin/fs": super::bindings::openidea::plugin::fs,
            "openidea:plugin/views": super::bindings::openidea::plugin::views,
            "openidea:plugin/settings": super::bindings::openidea::plugin::settings,
            "openidea:plugin/database": super::bindings::openidea::plugin::database,
            "openidea:plugin/mcp": super::bindings::openidea::plugin::mcp,
            "openidea:plugin/extensions": super::bindings::openidea::plugin::extensions,
        },
    });
}

/// The optional `providers` export.
pub(crate) mod providers_bindings {
    wasmtime::component::bindgen!({
        world: "plugin-providers",
        path: "../../wit",
        imports: { default: trappable },
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/log": super::bindings::openidea::plugin::log,
            "openidea:plugin/ui": super::bindings::openidea::plugin::ui,
            "openidea:plugin/storage": super::bindings::openidea::plugin::storage,
            "openidea:plugin/workspace": super::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": super::bindings::openidea::plugin::editor,
            "openidea:plugin/decorations": super::bindings::openidea::plugin::decorations,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
            "openidea:plugin/vcs": super::bindings::openidea::plugin::vcs,
            "openidea:plugin/build": super::bindings::openidea::plugin::build,
            "openidea:plugin/commit": super::bindings::openidea::plugin::commit,
            "openidea:plugin/events": super::bindings::openidea::plugin::events,
            "openidea:plugin/tasks": super::bindings::openidea::plugin::tasks,
            "openidea:plugin/diagnostics": super::bindings::openidea::plugin::diagnostics,
            "openidea:plugin/net": super::bindings::openidea::plugin::net,
            "openidea:plugin/secrets": super::bindings::openidea::plugin::secrets,
            "openidea:plugin/run": super::bindings::openidea::plugin::run,
            "openidea:plugin/process": super::bindings::openidea::plugin::process,
            "openidea:plugin/output": super::bindings::openidea::plugin::output,
            "openidea:plugin/auth": super::bindings::openidea::plugin::auth,
            "openidea:plugin/command-runner": super::bindings::openidea::plugin::command_runner,
            "openidea:plugin/language-servers": super::bindings::openidea::plugin::language_servers,
            "openidea:plugin/ipc": super::bindings::openidea::plugin::ipc,
            "openidea:plugin/fs": super::bindings::openidea::plugin::fs,
            "openidea:plugin/views": super::bindings::openidea::plugin::views,
            "openidea:plugin/settings": super::bindings::openidea::plugin::settings,
            "openidea:plugin/database": super::bindings::openidea::plugin::database,
            "openidea:plugin/mcp": super::bindings::openidea::plugin::mcp,
            "openidea:plugin/extensions": super::bindings::openidea::plugin::extensions,
        },
    });
}

/// The optional `view-provider` export.
pub(crate) mod views_bindings {
    wasmtime::component::bindgen!({
        world: "plugin-views",
        path: "../../wit",
        imports: { default: trappable },
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/log": super::bindings::openidea::plugin::log,
            "openidea:plugin/ui": super::bindings::openidea::plugin::ui,
            "openidea:plugin/storage": super::bindings::openidea::plugin::storage,
            "openidea:plugin/workspace": super::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": super::bindings::openidea::plugin::editor,
            "openidea:plugin/decorations": super::bindings::openidea::plugin::decorations,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
            "openidea:plugin/vcs": super::bindings::openidea::plugin::vcs,
            "openidea:plugin/build": super::bindings::openidea::plugin::build,
            "openidea:plugin/commit": super::bindings::openidea::plugin::commit,
            "openidea:plugin/events": super::bindings::openidea::plugin::events,
            "openidea:plugin/tasks": super::bindings::openidea::plugin::tasks,
            "openidea:plugin/diagnostics": super::bindings::openidea::plugin::diagnostics,
            "openidea:plugin/net": super::bindings::openidea::plugin::net,
            "openidea:plugin/secrets": super::bindings::openidea::plugin::secrets,
            "openidea:plugin/run": super::bindings::openidea::plugin::run,
            "openidea:plugin/process": super::bindings::openidea::plugin::process,
            "openidea:plugin/output": super::bindings::openidea::plugin::output,
            "openidea:plugin/auth": super::bindings::openidea::plugin::auth,
            "openidea:plugin/command-runner": super::bindings::openidea::plugin::command_runner,
            "openidea:plugin/language-servers": super::bindings::openidea::plugin::language_servers,
            "openidea:plugin/ipc": super::bindings::openidea::plugin::ipc,
            "openidea:plugin/fs": super::bindings::openidea::plugin::fs,
            "openidea:plugin/views": super::bindings::openidea::plugin::views,
            "openidea:plugin/settings": super::bindings::openidea::plugin::settings,
            "openidea:plugin/database": super::bindings::openidea::plugin::database,
            "openidea:plugin/mcp": super::bindings::openidea::plugin::mcp,
            "openidea:plugin/extensions": super::bindings::openidea::plugin::extensions,
        },
    });
}

use bindings::openidea::plugin::{
    build, commit, detail_types, diagnostics, editor, events, fs, invocation, ipc, log, net, process, secrets,
    settings, storage, tasks, types as wit, ui, vcs, views, workspace,
};

/// A project handle: its root and generation when borrowed.
pub struct ProjectRes {
    pub(crate) root: PathBuf,
    pub(crate) generation: u64,
}

/// A program a plugin started behind a handle (`process.start`); dropping the
/// handle ends it if it still runs.
pub struct ChildRes {
    id: u64,
    host: std::sync::Arc<dyn crate::HostApi>,
}

/// A project-bound background WebSocket owned by this plugin instance.
/// Releasing the component resource closes the underlying transport.
pub struct WebSocketRes {
    id: u64,
    host: std::sync::Arc<dyn crate::HostApi>,
}

impl Drop for WebSocketRes {
    fn drop(&mut self) {
        self.host.websocket_close(self.id);
    }
}

/// A response body still arriving, owned by this plugin instance. Releasing
/// the component resource closes the connection.
pub struct ResponseStreamRes {
    id: u64,
    status: u16,
    headers: Vec<(String, String)>,
    host: std::sync::Arc<dyn crate::HostApi>,
}

impl Drop for ResponseStreamRes {
    fn drop(&mut self) {
        self.host.http_stream_close(self.id);
    }
}

impl Drop for ChildRes {
    fn drop(&mut self) {
        self.host.release_process(self.id);
    }
}

/// The invoking window's focused editor.
pub struct EditorRes {
    ctx: EditorContext,
}

/// The current call's invocation (read from [`StoreData`]).
pub struct InvocationRes;

pub struct TaskRes {
    id: u64,
}

const MAX_EDITS: usize = 10_000;
const MAX_DIAGNOSTICS: usize = 5_000;
const MAX_REQUEST_BODY: usize = 8 << 20;
/// Upper bound for a WebSocket handshake; the call's remaining time can make it shorter.
const WEBSOCKET_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_FIND: u32 = 10_000;
const MAX_STATUS_TEXT: usize = 128;
const MAX_PICK_ITEMS: usize = 5000;
const MAX_PICK_KEY: usize = 256;
/// Filters of a `ui.pick-file` dialog, and extensions of each.
const MAX_FILE_FILTERS: usize = 32;
const MAX_ARGS: usize = 256;
const MAX_ARG_BYTES: usize = 4096;
const MAX_ENV: usize = 64;
const MAX_ENV_NAME: usize = 256;
const MAX_ENV_VALUE: usize = 4096;
/// Most output one `poll` / `wait` hands out, per stream.
const MAX_CHUNK: usize = 1 << 20;
/// Most text one `write` puts into a process's stdin.
const MAX_STDIN_BYTES: usize = 1 << 20;

type Fallible<T> = wasmtime::Result<Result<T, wit::Error>>;

pub(crate) fn to_wit(e: HostError) -> wit::Error {
    match e {
        HostError::Denied(c) => wit::Error::Denied(c),
        HostError::Stale => wit::Error::Stale,
        HostError::NotFound(m) => wit::Error::NotFound(m),
        HostError::Invalid(m) => wit::Error::Invalid(m),
        HostError::Cancelled => wit::Error::Cancelled,
        HostError::Failed(m) => wit::Error::Failed(m),
    }
}

fn notification_level(level: wit::NotificationLevel) -> NotificationLevel {
    match level {
        wit::NotificationLevel::Info => NotificationLevel::Info,
        wit::NotificationLevel::Warning => NotificationLevel::Warning,
        wit::NotificationLevel::Error => NotificationLevel::Error,
    }
}

/// A guest's `error` as text (`denied: net:example.com`, `stale`, …).
impl From<wit::Error> for crate::runtime::GuestError {
    fn from(e: wit::Error) -> Self {
        let clip = |m: String| clip(m, crate::runtime::MAX_TITLE * 16);
        match e {
            wit::Error::Denied(c) => Self::Denied(clip(c)),
            wit::Error::Stale => Self::Stale,
            wit::Error::NotFound(m) => Self::NotFound(clip(m)),
            wit::Error::Invalid(m) => Self::Invalid(clip(m)),
            wit::Error::Cancelled => Self::Cancelled,
            wit::Error::Failed(m) => Self::Failed(clip(m)),
        }
    }
}

fn pos(p: wit::Position) -> ide_core::Pos {
    ide_core::Pos::new(p.line, p.character)
}

fn range_to_wit(r: &ide_core::Range) -> wit::Range {
    wit::Range {
        start: wit::Position { line: r.start.line, character: r.start.col },
        end: wit::Position { line: r.end.line, character: r.end.col },
    }
}

impl StoreData {
    fn require(&self, cap: Capability) -> Result<(), wit::Error> {
        if self.granted.iter().any(|g| g.covers(&cap)) { Ok(()) } else { Err(wit::Error::Denied(cap.to_string())) }
    }

    /// `path` as the real path an `fs.read:…` grant covers, or what the plugin
    /// should be told instead (`denied` naming the capability to declare).
    /// The private plugin-dir and the install directory are readable without a
    /// grant; writing still needs `fs.write` or the private dir.
    fn granted_file(&self, path: &str) -> Result<PathBuf, wit::Error> {
        let mut granted = self.granted.clone();
        granted.extend(self.builtin_read_roots());
        sandbox::resolve_granted(&granted, path).map_err(Into::into)
    }

    /// The same for `fs.write:…`: a file that does not exist yet is resolved
    /// through the directory it would be created in.
    fn writable_file(&self, path: &str) -> Result<PathBuf, wit::Error> {
        let mut granted = self.granted.clone();
        if let Ok(dir) = self.host.plugin_dir() {
            granted.push(Capability::FsWrite(to_ipc(&dir)));
        }
        sandbox::resolve_writable(&granted, path).map_err(Into::into)
    }

    /// Private plugin-dir and install directory: readable without an `fs.read`
    /// grant; `editor.open` / `open-location` may use them without project.read.
    fn builtin_read_roots(&self) -> Vec<Capability> {
        let mut roots = Vec::new();
        if let Ok(dir) = self.host.plugin_dir() {
            roots.push(Capability::FsRead(to_ipc(&dir)));
        }
        if let Ok(dir) = self.host.install_dir() {
            roots.push(Capability::FsRead(to_ipc(&dir)));
        }
        roots
    }

    fn client(&self) -> Option<&str> {
        self.invocation.client.as_deref()
    }

    fn push<T: Send + 'static>(&mut self, value: T) -> wasmtime::Result<Resource<T>> {
        Ok(self.table.push(value)?)
    }

    pub(crate) fn new_invocation(&mut self) -> wasmtime::Result<Resource<InvocationRes>> {
        self.push(InvocationRes)
    }

    pub(crate) fn drop_invocation(&mut self, res: Resource<InvocationRes>) {
        let _ = self.table.delete(res);
    }
}

impl wit::Host for StoreData {}

impl log::Host for StoreData {
    fn log(&mut self, level: wit::LogLevel, message: String) -> wasmtime::Result<()> {
        let id = &self.plugin_id;
        let message = clip(message, crate::runtime::MAX_TEXT);
        match level {
            wit::LogLevel::Trace => tracing::trace!(plugin = %id, "{message}"),
            wit::LogLevel::Debug => tracing::debug!(plugin = %id, "{message}"),
            wit::LogLevel::Info => tracing::info!(plugin = %id, "{message}"),
            wit::LogLevel::Warn => tracing::warn!(plugin = %id, "{message}"),
            wit::LogLevel::Error => tracing::error!(plugin = %id, "{message}"),
        }
        Ok(())
    }
}

impl StoreData {
    fn pick_path(&mut self, prompt: Prompt) -> Fallible<Option<String>> {
        let answer = self.ask(prompt);
        Ok(answer.and_then(|answer| {
            let path = answer.and_then(|items| items.into_iter().next());
            if let Some(path) = &path {
                validate_ui_path(path)?;
            }
            Ok(path)
        }))
    }

    /// Asks the user and waits; the wait doesn't count against the call's
    /// wall-clock budget.
    fn ask(&mut self, prompt: Prompt) -> Result<Option<Vec<String>>, wit::Error> {
        let client = match (&prompt, &self.action_prompt_client) {
            (
                Prompt::QuickPick { .. }
                | Prompt::Input { multiline: false, .. }
                | Prompt::Confirm { .. }
                | Prompt::Message { .. },
                Some(client),
            ) => Some(client.clone()),
            _ => {
                self.require_interactive()?;
                self.invocation.client.clone()
            }
        };
        let started = Instant::now();
        let answer = self.host.ask(client.as_deref(), prompt, &self.cancel.token());
        let waited = started.elapsed();
        self.deadline += waited;
        self.call_started += waited;
        answer.map_err(to_wit)
    }

    /// The user's answer for a request to `host` under `net:ask`:
    /// `Some(_)` allows it (`true`: the host is remembered). `None` when
    /// nobody could be asked or the user refused. Commands and view actions pass
    /// their window; background and scheduled calls ask nobody, so only an
    /// already-allowed host connects there.
    fn ask_net(&mut self, host: &str) -> Result<Option<bool>, wit::Error> {
        let client = self.user_invoked.then(|| self.invocation.client.clone()).flatten();
        let subject = self.subject.clone();
        let started = Instant::now();
        let answer = self.host.net_ask(&subject, client.as_deref(), host, &self.cancel.token());
        // The wait doesn't count against the call's wall-clock budget.
        let waited = started.elapsed();
        self.deadline += waited;
        self.call_started += waited;
        answer.map_err(to_wit)
    }

    fn pick_prompt(
        &mut self,
        title: String,
        items: Vec<ui::PickItem>,
        multiple: bool,
        anchor: Option<crate::PickAnchor>,
    ) -> Result<Option<Vec<String>>, wit::Error> {
        if items.len() > MAX_PICK_ITEMS {
            return Err(wit::Error::Invalid(format!("more than {MAX_PICK_ITEMS} items")));
        }
        if items.iter().any(|i| i.key.len() > MAX_PICK_KEY) {
            return Err(wit::Error::Invalid(format!("an item key is longer than {MAX_PICK_KEY} bytes")));
        }
        let items = items
            .into_iter()
            .map(|i| PickItem {
                key: i.key,
                label: clip(i.label, MAX_TITLE),
                description: i.description.map(|d| clip(d, 1024)),
            })
            .collect();
        self.ask(Prompt::QuickPick { title: clip(title, MAX_TITLE), items, multiple, anchor })
    }

    /// A status item with its checked menu (`ui.set-status-item-menu`).
    fn status_item_with_menu(
        &self,
        item: ui::StatusItem,
        menu: Vec<ui::StatusMenuEntry>,
    ) -> Result<StatusItem, wit::Error> {
        let menu = status_menu(menu)?;
        self.host.check_status_menu(&menu).map_err(to_wit)?;
        Ok(StatusItem {
            text: clip(item.text, MAX_STATUS_TEXT),
            tooltip: item.tooltip.map(|t| clip(t, 1024)),
            command: item.command.map(|c| clip(c, 128)),
            menu,
        })
    }

    fn require_window(&self) -> Result<(), wit::Error> {
        self.require_interactive()?;
        if self.invocation.client.is_none() {
            return Err(wit::Error::Invalid("requires an invoking window".into()));
        }
        Ok(())
    }

    /// Non-modal UI presentation (revealing tool windows, opening content/log/diff tabs,
    /// locations, or terminals): allowed from commands/events and from MCP tool calls
    /// targeting an open project window.
    fn require_presentation_window(&self) -> Result<(), wit::Error> {
        if !self.interactive && !self.can_present {
            return Err(wit::Error::Invalid(
                "can only present UI from a command, event, or an MCP tool call in an open window".into(),
            ));
        }
        if self.invocation.client.is_none() {
            return Err(wit::Error::Invalid("requires an open project window".into()));
        }
        Ok(())
    }

    /// APIs reserved for commands and events exclude code-action resolution.
    fn require_interactive(&self) -> Result<(), wit::Error> {
        if self.interactive {
            return Ok(());
        }
        Err(wit::Error::Invalid("can only ask the user from a command or event".into()))
    }
}

/// Checks a status item's menu (`ui.set-status-item-menu`); the host checks that its commands are declared.
fn status_menu(entries: Vec<ui::StatusMenuEntry>) -> Result<Vec<crate::StatusMenuEntry>, wit::Error> {
    const MAX_ENTRIES: usize = 64;
    if entries.len() > MAX_ENTRIES {
        return Err(wit::Error::Invalid(format!("a status item menu has at most {MAX_ENTRIES} entries")));
    }
    let line = |text: &str, what: &str| {
        if text.trim().is_empty() || text.len() > 256 || text.chars().any(char::is_control) {
            Err(wit::Error::Invalid(format!("invalid menu {what} {text:?}")))
        } else {
            Ok(())
        }
    };
    let mut checked = Vec::with_capacity(entries.len());
    for entry in entries {
        checked.push(match entry {
            ui::StatusMenuEntry::Action(a) => {
                line(&a.label, "label")?;
                if let Some(description) = &a.description {
                    line(description, "description")?;
                }
                if a.argument.as_ref().is_some_and(|arg| arg.len() > 64 << 10) {
                    return Err(wit::Error::Invalid("a menu argument is limited to 64 KiB".into()));
                }
                crate::StatusMenuEntry::Action {
                    label: a.label,
                    description: a.description,
                    command: a.command,
                    argument: a.argument,
                }
            }
            ui::StatusMenuEntry::Separator => crate::StatusMenuEntry::Separator,
            ui::StatusMenuEntry::Header(label) => {
                line(&label, "header")?;
                crate::StatusMenuEntry::Header { label }
            }
        });
    }
    Ok(checked)
}

/// Checks `ui.notify` buttons; the host checks that their commands are declared.
fn notification_actions(actions: Vec<ui::NotificationAction>) -> Result<Vec<crate::NotificationAction>, wit::Error> {
    const MAX_ACTIONS: usize = 3;
    if actions.len() > MAX_ACTIONS {
        return Err(wit::Error::Invalid(format!("a notification has at most {MAX_ACTIONS} actions")));
    }
    let mut checked = Vec::with_capacity(actions.len());
    for a in actions {
        if a.label.trim().is_empty() || a.label.len() > 256 || a.label.chars().any(char::is_control) {
            return Err(wit::Error::Invalid(format!("invalid action label {:?}", a.label)));
        }
        if a.argument.as_ref().is_some_and(|arg| arg.len() > 64 << 10) {
            return Err(wit::Error::Invalid("an action argument is limited to 64 KiB".into()));
        }
        checked.push(crate::NotificationAction { label: a.label, command: a.command, argument: a.argument });
    }
    Ok(checked)
}

impl ui::Host for StoreData {
    fn notify(
        &mut self,
        level: wit::NotificationLevel,
        title: String,
        body: String,
        actions: Vec<ui::NotificationAction>,
    ) -> Fallible<()> {
        let actions = match notification_actions(actions) {
            Ok(actions) => actions,
            Err(e) => return Ok(Err(e)),
        };
        let (title, body) = (clip(title, MAX_TITLE), clip(body, 16 << 10));
        Ok(self.host.notify(self.client(), notification_level(level), title, body, actions).map_err(to_wit))
    }

    fn notify_project(
        &mut self,
        target: Resource<ProjectRes>,
        level: wit::NotificationLevel,
        title: String,
        body: String,
        actions: Vec<ui::NotificationAction>,
    ) -> Fallible<()> {
        let actions = match notification_actions(actions) {
            Ok(actions) => actions,
            Err(e) => return Ok(Err(e)),
        };
        let root = self.table.get(&target)?.root.clone();
        let (title, body) = (clip(title, MAX_TITLE), clip(body, 16 << 10));
        Ok(self.host.notify_project(&root, notification_level(level), title, body, actions).map_err(to_wit))
    }

    fn show_notification(
        &mut self,
        level: wit::NotificationLevel,
        title: String,
        body: String,
    ) -> wasmtime::Result<()> {
        let (title, body) = (clip(title, MAX_TITLE), clip(body, 16 << 10));
        // A plain notification has nothing the host could refuse.
        let _ = self.host.notify(self.client(), notification_level(level), title, body, Vec::new());
        Ok(())
    }

    fn set_status_item(&mut self, id: String, item: ui::StatusItem) -> wasmtime::Result<()> {
        let item = StatusItem {
            text: clip(item.text, MAX_STATUS_TEXT),
            tooltip: item.tooltip.map(|t| clip(t, 1024)),
            command: item.command.map(|c| clip(c, 128)),
            menu: Vec::new(),
        };
        self.host.status_item(&clip(id, 64), Some(item));
        Ok(())
    }

    fn remove_status_item(&mut self, id: String) -> wasmtime::Result<()> {
        self.host.status_item(&clip(id, 64), None);
        Ok(())
    }

    fn set_window_status_item(&mut self, id: String, item: ui::StatusItem) -> Fallible<()> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        let item = StatusItem {
            text: clip(item.text, MAX_STATUS_TEXT),
            tooltip: item.tooltip.map(|t| clip(t, 1024)),
            command: item.command.map(|c| clip(c, 128)),
            menu: Vec::new(),
        };
        Ok(self
            .host
            .window_status_item(self.invocation.client.as_deref().expect("checked"), &clip(id, 64), Some(item))
            .map_err(to_wit))
    }
    fn set_status_item_menu(
        &mut self,
        id: String,
        item: ui::StatusItem,
        menu: Vec<ui::StatusMenuEntry>,
    ) -> Fallible<()> {
        let item = match self.status_item_with_menu(item, menu) {
            Ok(item) => item,
            Err(e) => return Ok(Err(e)),
        };
        self.host.status_item(&clip(id, 64), Some(item));
        Ok(Ok(()))
    }
    fn set_window_status_item_menu(
        &mut self,
        id: String,
        item: ui::StatusItem,
        menu: Vec<ui::StatusMenuEntry>,
    ) -> Fallible<()> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        let item = match self.status_item_with_menu(item, menu) {
            Ok(item) => item,
            Err(e) => return Ok(Err(e)),
        };
        Ok(self
            .host
            .window_status_item(self.invocation.client.as_deref().expect("checked"), &clip(id, 64), Some(item))
            .map_err(to_wit))
    }
    fn remove_window_status_item(&mut self, id: String) -> Fallible<()> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        Ok(self
            .host
            .window_status_item(self.invocation.client.as_deref().expect("checked"), &clip(id, 64), None)
            .map_err(to_wit))
    }
    fn set_console_rules(&mut self, rules: Vec<ui::ConsoleRule>) -> Fallible<()> {
        let rules = rules
            .into_iter()
            .map(|r| crate::ConsoleRule {
                pattern: r.pattern,
                ignore_case: r.ignore_case,
                foreground: r.foreground,
                background: r.background,
                styles: r.styles,
                whole_line: r.whole_line,
                enabled: r.enabled,
            })
            .collect();
        Ok(self.host.console_rules(rules).map_err(to_wit))
    }
    fn set_console_links(&mut self, rules: Vec<ui::ConsoleLinkRule>) -> Fallible<()> {
        if let Err(e) = self.host.require_api("ui.set-console-links", 21) {
            return Ok(Err(to_wit(e)));
        }
        let rules = rules
            .into_iter()
            .map(|r| crate::ConsoleLinkRule {
                pattern: r.pattern,
                ignore_case: r.ignore_case,
                command: r.command,
                argument: r.argument,
                tooltip: r.tooltip,
                foreground: r.foreground,
                styles: r.styles,
                enabled: r.enabled,
            })
            .collect();
        Ok(self.host.console_links(rules).map_err(to_wit))
    }
    fn set_context(&mut self, key: String, value: ui::ContextValue) -> Fallible<()> {
        let valid_key =
            (1..=64).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'));
        if !valid_key {
            return Ok(Err(wit::Error::Invalid(format!("context key {key:?}: expected 1-64 of A-Za-z0-9_-"))));
        }
        // Kept as JSON text, which the windows parse into their context.
        let json = match value {
            ui::ContextValue::Flag(b) => b.to_string(),
            ui::ContextValue::Number(n) if n.fract() == 0.0 && n.abs() < 9e15 => (n as i64).to_string(),
            ui::ContextValue::Number(n) => match serde_json::Number::from_f64(n) {
                Some(n) => n.to_string(),
                None => return Ok(Err(wit::Error::Invalid("context value: not a finite number".into()))),
            },
            ui::ContextValue::Text(t) if t.len() <= 1024 => serde_json::Value::String(t).to_string(),
            ui::ContextValue::Text(_) => {
                return Ok(Err(wit::Error::Invalid("context value: text longer than 1024 bytes".into())));
            }
        };
        let client = self.invocation.client.clone();
        Ok(self.host.set_context(client.as_deref(), &key, Some(json)).map_err(to_wit))
    }

    fn remove_context(&mut self, key: String) -> wasmtime::Result<()> {
        let client = self.invocation.client.clone();
        // Nothing to remove under an invalid key.
        let _ = self.host.set_context(client.as_deref(), &key, None);
        Ok(())
    }

    fn copy_to_clipboard(&mut self, text: String) -> Fallible<()> {
        if let Err(e) = self.require(Capability::Clipboard) {
            return Ok(Err(e));
        }
        let client = self.invocation.client.clone();
        Ok(self.host.copy_to_clipboard(client.as_deref(), clip(text, crate::runtime::MAX_TEXT)).map_err(to_wit))
    }

    fn read_clipboard(&mut self) -> Fallible<ui::ClipboardContent> {
        if let Err(e) = self.require(Capability::ClipboardRead) {
            return Ok(Err(e));
        }
        // Never unattended: not from an event handler, a web view message or a command
        // another plugin ran through `command-runner` (its chain is not empty).
        let client = match &self.invocation.client {
            Some(client) if self.user_invoked && self.invocation.command_chain.is_empty() => client.clone(),
            _ => {
                let why = "clipboard.read (only in a command or view action the user ran)";
                return Ok(Err(wit::Error::Denied(why.into())));
            }
        };
        let started = Instant::now();
        let content = self.host.read_clipboard(&client, &self.cancel.token());
        // The window may ask the user first: the wait doesn't count against the call's budget.
        let waited = started.elapsed();
        self.deadline += waited;
        self.call_started += waited;
        let content = match content {
            Ok(content) => content,
            Err(e) => return Ok(Err(to_wit(e))),
        };
        let max = crate::runtime::MAX_CLIPBOARD_BYTES;
        if content.text.as_ref().is_some_and(|t| t.len() > max) || content.image.as_ref().is_some_and(|i| i.len() > max)
        {
            return Ok(Err(wit::Error::Failed(format!("the clipboard holds more than {} MiB", max >> 20))));
        }
        Ok(Ok(ui::ClipboardContent { text: content.text, image: content.image }))
    }

    fn open_url(&mut self, url: String) -> Fallible<()> {
        let trimmed = url.trim();
        let valid = (trimmed.starts_with("https://") || trimmed.starts_with("http://")) && trimmed.len() <= 8192;
        if !valid {
            return Ok(Err(wit::Error::Invalid(format!("{url:?}: expected an http:// or https:// URL"))));
        }
        let client = self.invocation.client.clone();
        Ok(self.host.open_url(client.as_deref(), trimmed.to_owned()).map_err(to_wit))
    }

    fn pick(&mut self, title: String, items: Vec<ui::PickItem>) -> Fallible<Option<String>> {
        let answer = self.pick_prompt(title, items, false, None);
        Ok(answer.map(|keys| keys.and_then(|keys| keys.into_iter().next())))
    }

    fn pick_at(
        &mut self,
        title: String,
        path: String,
        line: u32,
        items: Vec<ui::PickItem>,
    ) -> Fallible<Option<String>> {
        if let Err(error) = validate_ui_path(&path) {
            return Ok(Err(error));
        }
        let anchor = crate::PickAnchor { path, line };
        let answer = self.pick_prompt(title, items, false, Some(anchor));
        Ok(answer.map(|keys| keys.and_then(|keys| keys.into_iter().next())))
    }

    fn pick_directory(&mut self, title: String, initial: Option<String>) -> Fallible<Option<String>> {
        if let Some(path) = &initial
            && let Err(error) = validate_ui_path(path)
        {
            return Ok(Err(error));
        }
        self.pick_path(Prompt::PickDirectory { title: clip(title, MAX_TITLE), initial })
    }

    fn pick_file(&mut self, title: String, dialog: ui::FileDialog) -> Fallible<Option<String>> {
        let filters = dialog
            .filters
            .into_iter()
            .take(MAX_FILE_FILTERS)
            .map(|f| crate::PluginFileFilter {
                name: clip(f.name, MAX_TITLE),
                extensions: f.extensions.into_iter().take(MAX_FILE_FILTERS).map(|e| clip(e, MAX_PICK_KEY)).collect(),
            })
            .collect();
        // A suggested file name only: the dialog starts where the user last was, never at a
        // directory the plugin names.
        let name = dialog
            .name
            .and_then(|n| n.rsplit(['/', '\\']).next().map(str::to_owned))
            .filter(|n| !n.is_empty() && n != "." && n != "..")
            .map(|n| clip(n, MAX_TITLE));
        self.pick_path(Prompt::PickFile { title: clip(title, MAX_TITLE), save: dialog.save, name, filters })
    }

    fn pick_many(&mut self, title: String, items: Vec<ui::PickItem>) -> Fallible<Option<Vec<String>>> {
        Ok(self.pick_prompt(title, items, true, None))
    }

    fn input(&mut self, prompt: String, value: Option<String>) -> Fallible<Option<String>> {
        let prompt =
            Prompt::Input { prompt: clip(prompt, MAX_TITLE), value: value.map(|v| clip(v, 4096)), multiline: false };
        Ok(self.ask(prompt).map(|answer| answer.and_then(|text| text.into_iter().next())))
    }

    fn input_multiline(&mut self, prompt: String, value: Option<String>) -> Fallible<Option<String>> {
        let prompt =
            Prompt::Input { prompt: clip(prompt, MAX_TITLE), value: value.map(|v| clip(v, 4096)), multiline: true };
        Ok(self.ask(prompt).map(|answer| answer.and_then(|text| text.into_iter().next())))
    }

    fn confirm(&mut self, title: String, body: String) -> Fallible<bool> {
        let prompt = Prompt::Confirm { title: clip(title, MAX_TITLE), message: clip(body, 16 << 10) };
        Ok(self.ask(prompt).map(|answer| answer.is_some()))
    }

    fn message(&mut self, kind: wit::NotificationLevel, title: String, body: String) -> Fallible<()> {
        let prompt = Prompt::Message {
            level: notification_level(kind),
            title: clip(title, MAX_TITLE),
            message: clip(body, 16 << 10),
        };
        Ok(self.ask(prompt).map(|_| ()))
    }

    fn locale(&mut self) -> wasmtime::Result<String> {
        Ok(self.host.locale())
    }
}

impl storage::Host for StoreData {
    fn get(&mut self, key: String) -> Fallible<Option<String>> {
        if let Err(e) = self.require(Capability::Storage) {
            return Ok(Err(e));
        }
        Ok(self.host.storage_get(&key).map_err(to_wit))
    }

    fn set(&mut self, key: String, value: String) -> Fallible<()> {
        if let Err(e) = self.require(Capability::Storage) {
            return Ok(Err(e));
        }
        Ok(self.host.storage_set(&key, Some(value)).map_err(to_wit))
    }

    fn delete(&mut self, key: String) -> Fallible<()> {
        if let Err(e) = self.require(Capability::Storage) {
            return Ok(Err(e));
        }
        Ok(self.host.storage_set(&key, None).map_err(to_wit))
    }

    fn keys(&mut self, prefix: String) -> Fallible<Vec<String>> {
        if let Err(e) = self.require(Capability::Storage) {
            return Ok(Err(e));
        }
        Ok(self.host.storage_keys(&prefix).map_err(to_wit))
    }
}

impl workspace::Host for StoreData {
    fn open_project(&mut self, path: String, new_window: bool) -> Fallible<()> {
        if let Err(error) = self.require_interactive().and_then(|_| validate_ui_path(&path)) {
            return Ok(Err(error));
        }
        let client = self.invocation.client.clone();
        Ok(self.host.open_project(client.as_deref(), path, new_window).map_err(to_wit))
    }

    fn project_of(&mut self, path: String) -> wasmtime::Result<Option<Resource<ProjectRes>>> {
        self.host
            .project_of(Path::new(&path))
            .map(|root| {
                let generation = self.host.project_generation(&root).unwrap_or(0);
                self.push(ProjectRes { root, generation })
            })
            .transpose()
    }

    fn invoking_project(&mut self) -> wasmtime::Result<Option<Resource<ProjectRes>>> {
        // Only a project that is still open: a closed window's root is no project any more.
        let root = self.invocation.workspace_root.clone().filter(|root| self.host.projects().contains(root));
        root.map(|root| {
            let generation = self.host.project_generation(&root).unwrap_or(0);
            self.push(ProjectRes { root, generation })
        })
        .transpose()
    }

    fn projects(&mut self) -> Fallible<Vec<Resource<ProjectRes>>> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        let mut out = Vec::new();
        for root in self.host.projects() {
            let generation = self.host.project_generation(&root).unwrap_or(0);
            out.push(self.push(ProjectRes { root, generation })?);
        }
        Ok(Ok(out))
    }
}

impl workspace::HostProject for StoreData {
    fn search_text(
        &mut self,
        this: Resource<ProjectRes>,
        query: workspace::TextQuery,
        limit: u32,
    ) -> Fallible<workspace::TextSearch> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        let root = &self.table.get(&this)?.root;
        let query = crate::TextQuery {
            pattern: query.pattern,
            regex: query.regex,
            case_sensitive: query.case_sensitive,
            whole_word: query.whole_word,
            include: query.include,
            exclude: query.exclude,
        };
        Ok(self
            .host
            .search_text(self.client(), root, query, limit.min(10_000), &self.cancel.token(), self.deadline)
            .map(|s| workspace::TextSearch {
                limit_hit: s.limit_hit,
                matches: s
                    .matches
                    .into_iter()
                    .map(|m| workspace::TextMatch {
                        location: wit::Location {
                            path: to_ipc(&m.location.path),
                            range: range_to_wit(&m.location.range),
                        },
                        line: m.line,
                    })
                    .collect(),
            })
            .map_err(to_wit))
    }

    fn root(&mut self, this: Resource<ProjectRes>) -> Fallible<String> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        // Paths reach plugins in IPC form (`/` on Windows), as the UI's event paths do, so they compare as text.
        Ok(Ok(to_ipc(&self.table.get(&this)?.root)))
    }

    fn read_file(&mut self, this: Resource<ProjectRes>, path: String) -> Fallible<String> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        let root = self.table.get(&this)?.root.clone();
        let real = match self.resolve_in_project(&root, &path) {
            Ok(real) => real,
            Err(e) => {
                let e = if e.ends_with("no such file") { wit::Error::NotFound(e) } else { wit::Error::Invalid(e) };
                return Ok(Err(e));
            }
        };
        if let Some(text) = self.host.buffer_text(&real) {
            return Ok(Ok(text));
        }
        Ok(sandbox::read_text(&real).map_err(wit::Error::Failed))
    }

    fn read_bytes(&mut self, this: Resource<ProjectRes>, path: String) -> Fallible<Vec<u8>> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        let root = self.table.get(&this)?.root.clone();
        let real = match self.resolve_in_project(&root, &path) {
            Ok(real) => real,
            Err(e) => {
                let e = if e.ends_with("no such file") { wit::Error::NotFound(e) } else { wit::Error::Invalid(e) };
                return Ok(Err(e));
            }
        };
        // The bytes on disk: an unsaved text buffer does not apply, binary files are the point.
        Ok(sandbox::read_bytes(&real).map_err(wit::Error::Failed))
    }

    fn exists(&mut self, this: Resource<ProjectRes>, path: String) -> Fallible<bool> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        let root = self.table.get(&this)?.root.clone();
        match self.inside_project(&root, &path) {
            Err(e) => Ok(Err(wit::Error::Invalid(e))),
            Ok(false) => {
                Ok(Err(wit::Error::Invalid(format!("{path}: access outside the project root is not allowed"))))
            }
            Ok(true) => {
                let requested = Path::new(&path);
                let joined =
                    |root: &Path| if requested.is_absolute() { requested.to_path_buf() } else { root.join(requested) };
                let mut exists = joined(&root).exists();
                if !exists && !requested.is_absolute() {
                    exists = self.host.member_roots(&root).iter().any(|root| joined(root).exists());
                }
                Ok(Ok(exists))
            }
        }
    }

    fn stat(&mut self, this: Resource<ProjectRes>, path: String) -> Fallible<workspace::FileStat> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        let root = self.table.get(&this)?.root.clone();
        let real = match self.resolve_in_project(&root, &path) {
            Ok(real) => real,
            Err(e) => {
                let e = if e.ends_with("no such file") { wit::Error::NotFound(e) } else { wit::Error::Invalid(e) };
                return Ok(Err(e));
            }
        };
        Ok(file_stat(&real, &path))
    }

    fn find_files(&mut self, this: Resource<ProjectRes>, glob: String, limit: u32) -> Fallible<Vec<String>> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        let root = self.table.get(&this)?.root.clone();
        let deadline = Instant::now() + self.io_timeout();
        let result = self.host.find_files(&root, &glob, limit.min(MAX_FIND) as usize, &self.cancel.token(), deadline);
        if result.is_err() {
            self.grant_io_error_grace();
        }
        Ok(result.map_err(to_wit))
    }

    fn symbols(
        &mut self,
        this: Resource<ProjectRes>,
        query: String,
        limit: u32,
    ) -> Fallible<Vec<workspace::SymbolInfo>> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        if query.len() > 256 {
            return Ok(Err(wit::Error::Invalid("symbol query exceeds 256 UTF-8 bytes".into())));
        }
        let root = &self.table.get(&this)?.root;
        Ok(self
            .host
            .symbols(root, &query, limit.min(1000) as usize, &self.cancel.token(), self.deadline)
            .map(|symbols| {
                symbols
                    .into_iter()
                    .map(|s| workspace::SymbolInfo {
                        name: s.name,
                        kind: s.kind,
                        container: s.container,
                        location: wit::Location {
                            path: to_ipc(&s.location.path),
                            range: range_to_wit(&s.location.range),
                        },
                    })
                    .collect()
            })
            .map_err(to_wit))
    }

    fn write_file(&mut self, this: Resource<ProjectRes>, path: String, text: String) -> Fallible<()> {
        if let Err(e) = self.require(Capability::ProjectWrite) {
            return Ok(Err(e));
        }
        if text.len() > sandbox::MAX_WRITE_BYTES {
            return Ok(Err(too_much_to_write(&path)));
        }
        let root = self.table.get(&this)?.root.clone();
        let real = match self.resolve_writable_in_project(&root, &path) {
            Ok(real) => real,
            Err(e) => return Ok(Err(wit::Error::Invalid(e))),
        };
        // The directories it goes in are created, like a new file in the project view.
        if let Some(parent) = real.parent()
            && let Err(e) = std::fs::create_dir_all(parent)
        {
            return Ok(Err(wit::Error::Failed(format!("{path}: {e}"))));
        }
        Ok(self.host.write_text_file(&real, &text).map_err(to_wit))
    }

    fn generation(&mut self, this: Resource<ProjectRes>) -> Fallible<u64> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        if let Err(e) = self.host.require_api("project.generation", 18) {
            return Ok(Err(to_wit(e)));
        }
        let root = self.table.get(&this)?.root.clone();
        Ok(self.host.project_generation(&root).map_err(to_wit))
    }

    fn drop(&mut self, rep: Resource<ProjectRes>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

impl editor::Host for StoreData {
    fn document_at(&mut self, project: Resource<ProjectRes>, path: String) -> Fallible<editor::Document> {
        if let Err(error) = self.require(Capability::ProjectRead).and_then(|_| self.require(Capability::EditorRead)) {
            return Ok(Err(error));
        }
        let root = self.table.get(&project)?.root.clone();
        let path = match self.resolve_in_project(&root, &path) {
            Ok(path) => path,
            Err(error) => return Ok(Err(wit::Error::Invalid(error))),
        };
        Ok(match self.host.document(&path) {
            Some((version, text)) => Ok(editor::Document { version, text }),
            None => Err(wit::Error::NotFound(format!("{} is not open", path.display()))),
        })
    }

    fn apply_edits_at(
        &mut self,
        project: Resource<ProjectRes>,
        path: String,
        version: u64,
        edits: Vec<wit::TextEdit>,
    ) -> Fallible<u64> {
        if let Err(error) = self.require(Capability::ProjectRead).and_then(|_| self.require(Capability::EditorWrite)) {
            return Ok(Err(error));
        }
        if edits.len() > MAX_EDITS {
            return Ok(Err(wit::Error::Invalid(format!("more than {MAX_EDITS} edits"))));
        }
        if edits.iter().map(|edit| edit.text.len()).sum::<usize>() > crate::runtime::MAX_TEXT * 8 {
            return Ok(Err(wit::Error::Invalid("edits too large".into())));
        }
        let root = self.table.get(&project)?.root.clone();
        let path = match self.resolve_background_document_in_project(&root, &path) {
            Ok(path) => path,
            Err(error) => return Ok(Err(wit::Error::Invalid(error))),
        };
        let edits = edits
            .into_iter()
            .map(|edit| ide_core::TextEdit {
                range: ide_core::Range::new(pos(edit.range.start), pos(edit.range.end)),
                new_text: edit.text,
            })
            .collect();
        Ok(self.host.apply_edits(None, &path, version, edits).map_err(to_wit))
    }

    fn open_editors(&mut self) -> Fallible<Vec<editor::OpenEditor>> {
        if let Err(e) = self.require(Capability::EditorRead).and_then(|_| self.require_window()) {
            return Ok(Err(e));
        }
        Ok(self
            .host
            .open_editors(self.client().unwrap())
            .map(|items| {
                items
                    .into_iter()
                    .map(|e| editor::OpenEditor {
                        path: e.path,
                        language: e.language,
                        dirty: e.dirty,
                        active: e.active,
                    })
                    .collect()
            })
            .map_err(to_wit))
    }
    fn open(&mut self, path: String, selection: Option<wit::Range>) -> Fallible<()> {
        self.open_editor(path, selection, false)
    }
    fn open_as_text(&mut self, path: String, selection: Option<wit::Range>) -> Fallible<()> {
        self.open_editor(path, selection, true)
    }
}

fn core_range(r: wit::Range) -> ide_core::Range {
    ide_core::Range::new(pos(r.start), pos(r.end))
}

impl StoreData {
    fn open_editor(&mut self, path: String, selection: Option<wit::Range>, as_text: bool) -> Fallible<()> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        let real = match self.openable_path(&path) {
            Ok(p) => p,
            Err(e) => return Ok(Err(e)),
        };
        Ok(self.host.editor_open(self.client().unwrap(), &real, selection.map(core_range), as_text).map_err(to_wit))
    }
    /// A `project` resource's path: inside the resource's root, or — for a
    /// project window group — inside any of its member roots (as the editor and
    /// LSP resolve them). When no root accepts the path, the resource root's own
    /// refusal is the error, as if there were no members.
    fn resolve_in_project(&self, root: &Path, path: &str) -> Result<PathBuf, String> {
        sandbox::resolve_in_root(root, path).or_else(|root_error| {
            sandbox::resolve_in_roots(&self.host.member_roots(root), path).map_err(|_| root_error)
        })
    }
    /// [`Self::resolve_in_project`] for a content write's destination.
    fn resolve_writable_in_project(&self, root: &Path, path: &str) -> Result<PathBuf, String> {
        sandbox::resolve_writable_in_root(root, path).or_else(|root_error| {
            sandbox::resolve_writable_in_roots(&self.host.member_roots(root), path).map_err(|_| root_error)
        })
    }
    /// A background document edit is the only plugin operation that changes an
    /// editor on behalf of a remote peer.  It therefore rejects links and IDE
    /// control directories instead of using the normal read resolver.
    fn resolve_background_document_in_project(&self, root: &Path, path: &str) -> Result<PathBuf, String> {
        sandbox::resolve_background_document_in_root(root, path).or_else(|root_error| {
            sandbox::resolve_background_document_in_roots(&self.host.member_roots(root), path).map_err(|_| root_error)
        })
    }
    /// Whether a `project` resource's path lands inside the resource's root or
    /// any member of its workspace group, without requiring it to exist.
    fn inside_project(&self, root: &Path, path: &str) -> Result<bool, String> {
        sandbox::inside_root(root, path)
            .or_else(|root_error| sandbox::inside_roots(&self.host.member_roots(root), path).map_err(|_| root_error))
    }
    fn decoration_path(&self, path: &str) -> Result<PathBuf, wit::Error> {
        if Path::new(path).is_absolute() {
            return Ok(PathBuf::from(path));
        }
        let root = self
            .invocation
            .workspace_root
            .as_ref()
            .ok_or_else(|| wit::Error::Invalid("relative decorations need an invoking project".into()))?;
        sandbox::resolve_in_root(root, path).map_err(wit::Error::Invalid)
    }
    fn openable_path(&self, path: &str) -> Result<PathBuf, wit::Error> {
        if let Ok(real) = sandbox::resolve_granted(&self.builtin_read_roots(), path) {
            return Ok(real);
        }
        self.require(Capability::ProjectRead)?;
        let root = self
            .invocation
            .workspace_root
            .as_ref()
            .ok_or_else(|| wit::Error::Invalid("no project is open in this window".into()))?;
        sandbox::resolve_in_root(root, path).map_err(wit::Error::Invalid)
    }
}

impl detail_types::Host for StoreData {}

impl editor::HostTextEditor for StoreData {
    fn set_selections(&mut self, this: Resource<EditorRes>, selections: Vec<wit::Range>) -> Fallible<()> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        if selections.is_empty() || selections.len() > 1000 {
            return Ok(Err(wit::Error::Invalid("requires 1-1000 selections".into())));
        }
        let path = &self.table.get(&this)?.ctx.path;
        Ok(self
            .host
            .editor_ranges(self.client().unwrap(), path, selections.into_iter().map(core_range).collect(), false)
            .map_err(to_wit))
    }
    fn reveal(&mut self, this: Resource<EditorRes>, range: wit::Range) -> Fallible<()> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        let path = &self.table.get(&this)?.ctx.path;
        Ok(self.host.editor_ranges(self.client().unwrap(), path, vec![core_range(range)], true).map_err(to_wit))
    }

    fn path(&mut self, this: Resource<EditorRes>) -> wasmtime::Result<String> {
        Ok(to_ipc(&self.table.get(&this)?.ctx.path))
    }

    fn language(&mut self, this: Resource<EditorRes>) -> wasmtime::Result<String> {
        Ok(self.table.get(&this)?.ctx.language.clone())
    }

    fn document(&mut self, this: Resource<EditorRes>) -> Fallible<editor::Document> {
        if let Err(e) = self.require(Capability::EditorRead) {
            return Ok(Err(e));
        }
        let path = self.table.get(&this)?.ctx.path.clone();
        Ok(match self.host.document(&path) {
            Some((version, text)) => Ok(editor::Document { version, text }),
            None => Err(wit::Error::NotFound(format!("{} is not open", path.display()))),
        })
    }

    fn selections(&mut self, this: Resource<EditorRes>) -> Fallible<Vec<wit::Range>> {
        if let Err(e) = self.require(Capability::EditorRead) {
            return Ok(Err(e));
        }
        Ok(Ok(self.table.get(&this)?.ctx.selections.iter().map(range_to_wit).collect()))
    }

    fn visible_lines(&mut self, this: Resource<EditorRes>) -> Fallible<Option<(u32, u32)>> {
        if let Err(e) = self.require(Capability::EditorRead) {
            return Ok(Err(e));
        }
        Ok(Ok(self.table.get(&this)?.ctx.visible_lines))
    }

    fn apply_edits(&mut self, this: Resource<EditorRes>, version: u64, edits: Vec<wit::TextEdit>) -> Fallible<u64> {
        if let Err(e) = self.require(Capability::EditorWrite) {
            return Ok(Err(e));
        }
        if edits.len() > MAX_EDITS {
            return Ok(Err(wit::Error::Invalid(format!("more than {MAX_EDITS} edits"))));
        }
        let total: usize = edits.iter().map(|e| e.text.len()).sum();
        if total > crate::runtime::MAX_TEXT * 8 {
            return Ok(Err(wit::Error::Invalid("edits too large".into())));
        }
        let path = self.table.get(&this)?.ctx.path.clone();
        let edits: Vec<ide_core::TextEdit> = edits
            .into_iter()
            .map(|e| ide_core::TextEdit {
                range: ide_core::Range::new(pos(e.range.start), pos(e.range.end)),
                new_text: e.text,
            })
            .collect();
        let client = self.invocation.client.clone();
        Ok(self.host.apply_edits(client.as_deref(), &path, version, edits).map_err(to_wit))
    }

    fn drop(&mut self, rep: Resource<EditorRes>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

impl invocation::Host for StoreData {}

impl invocation::HostInvocation for StoreData {
    fn project(&mut self, _this: Resource<InvocationRes>) -> wasmtime::Result<Option<Resource<ProjectRes>>> {
        match self.invocation.workspace_root.clone() {
            Some(root) => {
                let generation = self.host.project_generation(&root).unwrap_or(0);
                Ok(Some(self.push(ProjectRes { root, generation })?))
            }
            None => Ok(None),
        }
    }

    fn editor(&mut self, _this: Resource<InvocationRes>) -> wasmtime::Result<Option<Resource<EditorRes>>> {
        match self.invocation.editor.clone() {
            Some(ctx) => Ok(Some(self.push(EditorRes { ctx })?)),
            None => Ok(None),
        }
    }

    fn selected_paths(&mut self, _this: Resource<InvocationRes>) -> wasmtime::Result<Vec<String>> {
        Ok(self.invocation.selected_paths.iter().take(MAX_FIND as usize).map(|p| to_ipc(p)).collect())
    }

    fn git_action_context(
        &mut self,
        _this: Resource<InvocationRes>,
    ) -> wasmtime::Result<Option<invocation::GitActionContext>> {
        if self.require(Capability::VcsRead).is_err()
            || self.host.require_api("invocation.git-action-context", 21).is_err()
        {
            return Ok(None);
        }
        Ok(self.invocation.git_action.as_ref().map(|context| invocation::GitActionContext {
            repositories: context.repositories.clone(),
            branch: context.branch.as_ref().map(|branch| invocation::GitActionBranch {
                name: branch.name.clone(),
                full_ref: branch.full_ref.clone(),
                remote: branch.remote,
            }),
        }))
    }

    fn drop(&mut self, rep: Resource<InvocationRes>) -> wasmtime::Result<()> {
        // Owned by the host for the duration of the call.
        let _ = rep;
        Ok(())
    }
}

impl vcs::Host for StoreData {
    fn log(
        &mut self,
        project: Resource<ProjectRes>,
        path: Option<String>,
        limit: u32,
    ) -> Fallible<Vec<vcs::CommitInfo>> {
        if let Err(e) = self.require(Capability::VcsRead) {
            return Ok(Err(e));
        }
        let root = &self.table.get(&project)?.root;
        Ok(self
            .host
            .vcs_log(root, path.as_deref(), limit.min(1000), &self.cancel.token())
            .map(|v| {
                v.into_iter()
                    .map(|c| vcs::CommitInfo {
                        id: c.id,
                        short_id: c.short_id,
                        author: c.author,
                        author_email: c.author_email,
                        date: c.date,
                        subject: c.subject,
                        body: c.body,
                        parents: c.parents,
                    })
                    .collect()
            })
            .map_err(to_wit))
    }
    fn blame(&mut self, project: Resource<ProjectRes>, path: String) -> Fallible<Vec<vcs::BlameLine>> {
        if let Err(e) = self.require(Capability::VcsRead) {
            return Ok(Err(e));
        }
        let root = &self.table.get(&project)?.root;
        Ok(self
            .host
            .vcs_blame(self.client(), root, &path)
            .map(|v| {
                v.into_iter()
                    .map(|c| vcs::BlameLine {
                        line: c.line,
                        commit: c.commit,
                        author: c.author,
                        date: c.date,
                        summary: c.summary,
                    })
                    .collect()
            })
            .map_err(to_wit))
    }
    fn diff(
        &mut self,
        project: Resource<ProjectRes>,
        path: Option<String>,
        against: Option<String>,
    ) -> Fallible<Option<String>> {
        if let Err(e) = self.require(Capability::VcsRead) {
            return Ok(Err(e));
        }
        let root = &self.table.get(&project)?.root;
        Ok(self.host.vcs_diff(root, path.as_deref(), against.as_deref(), &self.cancel.token()).map_err(to_wit))
    }

    fn status(&mut self, project: Resource<ProjectRes>) -> Fallible<Option<vcs::RepositoryStatus>> {
        if let Err(e) = self.require(Capability::VcsRead) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        // A full working-tree status takes seconds in a large repository, and the plugin can't
        // make it cheaper: that time doesn't count against the call's wall-clock budget.
        let started = Instant::now();
        let status = self.host.vcs_status(&root);
        let waited = started.elapsed();
        self.deadline += waited;
        self.call_started += waited;
        Ok(status
            .map(|s| {
                s.map(|s| vcs::RepositoryStatus {
                    root: s.root,
                    branch: s.branch,
                    commit: s.commit,
                    upstream: s.upstream,
                    ahead: s.ahead,
                    behind: s.behind,
                    operation: s.operation,
                    changed_files: s.changed_files,
                })
            })
            .map_err(to_wit))
    }

    fn fetch(&mut self, project: Resource<ProjectRes>) -> Fallible<()> {
        if let Err(e) = self.require(Capability::VcsWrite) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let token = self.cancel.token();
        Ok(self.host.vcs_fetch(&root, &token).map_err(to_wit))
    }

    fn remotes(&mut self, project: Resource<ProjectRes>) -> Fallible<Vec<(String, String)>> {
        if let Err(e) = self.require(Capability::VcsRead) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        Ok(self.host.vcs_remotes(&root).map_err(to_wit))
    }

    fn roots(&mut self, project: Resource<ProjectRes>) -> Fallible<Vec<String>> {
        if let Err(e) = self.require(Capability::VcsRead) {
            return Ok(Err(e));
        }
        Ok(self.host.vcs_roots(&self.table.get(&project)?.root).map_err(to_wit))
    }

    fn repository_at(&mut self, project: Resource<ProjectRes>, path: String) -> Fallible<Option<vcs::RepositoryInfo>> {
        if let Err(e) = self.require(Capability::VcsRead) {
            return Ok(Err(e));
        }
        Ok(self
            .host
            .vcs_repository_at(&self.table.get(&project)?.root, &path)
            .map(|r| {
                r.map(|r| vcs::RepositoryInfo {
                    root: r.root,
                    relative_path: r.relative_path,
                    branch: r.branch,
                    commit: r.commit,
                    upstream: r.upstream,
                    ahead: r.ahead,
                    remotes: r.remotes,
                })
            })
            .map_err(to_wit))
    }
}

impl build::Host for StoreData {
    fn dependencies(
        &mut self,
        project: Resource<ProjectRes>,
        module: Option<String>,
    ) -> Fallible<Vec<build::DependencyNode>> {
        if let Err(e) = self.require(Capability::BuildRead) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        Ok(self
            .host
            .build_dependencies(&root, module.as_deref())
            .map(|nodes| {
                nodes
                    .into_iter()
                    .map(|n| build::DependencyNode {
                        group: n.group,
                        artifact: n.artifact,
                        version: n.version,
                        scope: n.scope,
                        status: match n.status {
                            crate::DependencyStatus::Resolved => build::DependencyStatus::Resolved,
                            crate::DependencyStatus::OmittedForConflict => build::DependencyStatus::OmittedForConflict,
                            crate::DependencyStatus::OmittedForDuplicate => {
                                build::DependencyStatus::OmittedForDuplicate
                            }
                            crate::DependencyStatus::VersionManaged => build::DependencyStatus::VersionManaged,
                        },
                        requested_version: n.requested_version,
                        parent: n.parent,
                    })
                    .collect()
            })
            .map_err(to_wit))
    }

    fn sdks(&mut self, project: Resource<ProjectRes>, kind: Option<String>) -> Fallible<Vec<build::SdkInfo>> {
        if let Err(e) = self.require(Capability::BuildRead) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        Ok(self
            .host
            .build_sdks(&root, kind.as_deref())
            .map(|sdks| {
                sdks.into_iter()
                    .map(|s| build::SdkInfo {
                        kind: s.kind,
                        name: s.name,
                        path: s.path,
                        version: s.version,
                        source: s.source,
                        home: s.home,
                        active: s.active,
                    })
                    .collect()
            })
            .map_err(to_wit))
    }

    fn artifacts(&mut self, project: Resource<ProjectRes>) -> Fallible<Vec<build::ArtifactInfo>> {
        if let Err(e) = self.require(Capability::BuildRead) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        Ok(self
            .host
            .build_artifacts(&root)
            .map(|artifacts| {
                artifacts
                    .into_iter()
                    .map(|a| build::ArtifactInfo {
                        id: a.id,
                        origin: match a.origin {
                            crate::ArtifactOrigin::BuildModel => build::ArtifactOrigin::BuildModel,
                            crate::ArtifactOrigin::ProjectStructure => build::ArtifactOrigin::ProjectStructure,
                        },
                        tool: a.tool,
                        name: a.name,
                        kind: match a.kind {
                            crate::ArtifactKind::Jar => build::ArtifactKind::Jar,
                            crate::ArtifactKind::War => build::ArtifactKind::War,
                            crate::ArtifactKind::WarExploded => build::ArtifactKind::WarExploded,
                        },
                        module: a.module,
                        output_directory: a.output_directory,
                        main_class: a.main_class,
                        include_libraries: a.include_libraries,
                    })
                    .collect()
            })
            .map_err(to_wit))
    }

    fn maven_projects(&mut self, project: Resource<ProjectRes>) -> Fallible<Vec<build::MavenProjectInfo>> {
        if let Err(e) = self.require(Capability::BuildRead) {
            return Ok(Err(e));
        }
        if let Err(e) = self.host.require_api("build.maven-projects", 23) {
            return Ok(Err(to_wit(e)));
        }
        let root = self.table.get(&project)?.root.clone();
        Ok(self
            .host
            .build_maven_projects(&root)
            .map(|projects| {
                projects
                    .into_iter()
                    .map(|p| build::MavenProjectInfo {
                        pom: p.pom,
                        dir: p.dir,
                        group_id: p.group_id,
                        artifact_id: p.artifact_id,
                        version: p.version,
                        packaging: p.packaging,
                        display_name: p.display_name,
                        parent: p.parent,
                        modules: p.modules,
                        aggregated: p.aggregated,
                        plugins: p
                            .plugins
                            .into_iter()
                            .map(|pl| build::MavenPluginInfo {
                                group_id: pl.group_id,
                                artifact_id: pl.artifact_id,
                                version: pl.version,
                                prefix: pl.prefix,
                                goals: pl.goals,
                            })
                            .collect(),
                        profiles: p.profiles,
                        synced: p.synced,
                        stale: p.stale,
                    })
                    .collect()
            })
            .map_err(to_wit))
    }

    fn maven_dependencies(
        &mut self,
        project: Resource<ProjectRes>,
        pom: String,
    ) -> Fallible<Vec<build::MavenDependencyNode>> {
        if let Err(e) = self.require(Capability::BuildRead) {
            return Ok(Err(e));
        }
        if let Err(e) = self.host.require_api("build.maven-dependencies", 23) {
            return Ok(Err(to_wit(e)));
        }
        if pom.trim().is_empty() || pom.len() > 4096 || pom.contains('\0') {
            return Ok(Err(wit::Error::Invalid("invalid pom path".into())));
        }
        let root = self.table.get(&project)?.root.clone();
        Ok(self
            .host
            .build_maven_dependencies(&root, &pom)
            .map(|nodes| {
                nodes
                    .into_iter()
                    .map(|n| build::MavenDependencyNode {
                        group: n.group,
                        artifact: n.artifact,
                        version: n.version,
                        kind: n.kind,
                        classifier: n.classifier,
                        scope: n.scope,
                        optional: n.optional,
                        status: match n.status {
                            crate::DependencyStatus::Resolved => build::DependencyStatus::Resolved,
                            crate::DependencyStatus::OmittedForConflict => build::DependencyStatus::OmittedForConflict,
                            crate::DependencyStatus::OmittedForDuplicate => {
                                build::DependencyStatus::OmittedForDuplicate
                            }
                            crate::DependencyStatus::VersionManaged => build::DependencyStatus::VersionManaged,
                        },
                        requested_version: n.requested_version,
                        size_bytes: n.size_bytes,
                        parent: n.parent,
                    })
                    .collect()
            })
            .map_err(to_wit))
    }

    fn reload_maven(&mut self) -> Fallible<()> {
        if let Err(e) = self.require(Capability::BuildRun) {
            return Ok(Err(e));
        }
        if let Err(e) = self.host.require_api("build.reload-maven", 23) {
            return Ok(Err(to_wit(e)));
        }
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        Ok(self
            .host
            .build_reload_maven(self.invocation.client.as_deref().unwrap(), &self.cancel.token(), self.remaining())
            .map_err(to_wit))
    }

    fn run_maven(&mut self, request: build::MavenRunRequest) -> Fallible<()> {
        if let Err(e) = self.require(Capability::BuildRun) {
            return Ok(Err(e));
        }
        if let Err(e) = self.host.require_api("build.run-maven", 23) {
            return Ok(Err(to_wit(e)));
        }
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        if request.pom.trim().is_empty() || request.pom.len() > 4096 || request.pom.contains('\0') {
            return Ok(Err(wit::Error::Invalid("invalid pom path".into())));
        }
        if request.goals.is_empty()
            || request.goals.len() > 128
            || request.goals.iter().any(|g| g.trim().is_empty() || g.len() > 4096 || g.contains(['\0', '\r', '\n']))
        {
            return Ok(Err(wit::Error::Invalid("invalid Maven goals".into())));
        }
        if let Some(ref name) = request.name
            && (name.trim().is_empty() || name.len() > crate::runtime::MAX_TITLE || name.contains(['\0', '\r', '\n']))
        {
            return Ok(Err(wit::Error::Invalid("invalid configuration name".into())));
        }
        let req = crate::MavenRunRequest {
            pom: request.pom,
            goals: request.goals,
            debug: request.debug,
            name: request.name,
            save_configuration: request.save_configuration,
        };
        Ok(self
            .host
            .build_run_maven(self.invocation.client.as_deref().unwrap(), req, &self.cancel.token(), self.remaining())
            .map_err(to_wit))
    }
}

impl commit::Host for StoreData {
    fn pending_commit(&mut self) -> Fallible<Option<commit::CommitDraft>> {
        if let Err(e) = self.require(Capability::VcsRead) {
            return Ok(Err(e));
        }
        if let Err(e) = self.require_interactive() {
            return Ok(Err(e));
        }
        // Waiting for the window (saving, diffing) doesn't count against the call's budget.
        let client = self.invocation.client.clone();
        let started = Instant::now();
        let draft = self.host.pending_commit(client.as_deref(), &self.cancel.token());
        let waited = started.elapsed();
        self.deadline += waited;
        self.call_started += waited;
        Ok(draft.map(|d| d.map(commit_draft_to_wit)).map_err(to_wit))
    }

    fn set_commit_message(&mut self, revision: u64, message: String) -> Fallible<()> {
        if let Err(e) = self.require(Capability::VcsWrite) {
            return Ok(Err(e));
        }
        if let Err(e) = self.require_interactive() {
            return Ok(Err(e));
        }
        if message.len() > MAX_COMMIT_MESSAGE {
            return Ok(Err(wit::Error::Invalid(format!("a commit message is at most {MAX_COMMIT_MESSAGE} bytes"))));
        }
        let client = self.invocation.client.clone();
        Ok(self.host.set_commit_message(client.as_deref(), revision, message).map_err(to_wit))
    }
}

/// Longest commit message a plugin may set.
const MAX_COMMIT_MESSAGE: usize = 64 << 10;

pub(crate) fn commit_draft_to_wit(d: crate::types::CommitDraft) -> commit::CommitDraft {
    commit::CommitDraft {
        revision: d.revision,
        message: d.message,
        amend: d.amend,
        changes: d
            .changes
            .into_iter()
            .map(|c| commit::CommitChange {
                repository: c.repository,
                path: c.path,
                old_path: c.old_path,
                status: c.status,
                diff: c.diff,
                truncated: c.truncated,
            })
            .collect(),
    }
}

impl events::Host for StoreData {
    fn subscribe(&mut self, kind: String) -> Fallible<()> {
        let Some(kind) = EventKind::parse(&kind) else {
            return Ok(Err(wit::Error::Invalid(format!("no event kind {kind:?} in this OpenIDEA"))));
        };
        if matches!(
            kind,
            EventKind::FileClosed
                | EventKind::SettingsChanged
                | EventKind::InputModeChanged
                | EventKind::RunExited
                | EventKind::TerminalExited
                | EventKind::ContentTabAction
        ) && let Err(e) = self.host.require_api(kind.name(), 4)
        {
            return Ok(Err(to_wit(e)));
        }
        if matches!(kind, EventKind::RunStarted | EventKind::RunOutput | EventKind::ProjectTreeExpanded)
            && let Err(e) = self.host.require_api(kind.name(), 21)
        {
            return Ok(Err(to_wit(e)));
        }
        if matches!(kind, EventKind::BuildSynced | EventKind::JavaClassesRedefined)
            && let Err(e) = self.host.require_api(kind.name(), 23)
        {
            return Ok(Err(to_wit(e)));
        }
        if kind == EventKind::ExtensionsChanged
            && let Err(e) = self.host.require_api(kind.name(), 5)
        {
            return Ok(Err(to_wit(e)));
        }
        if kind == EventKind::ProjectClosed
            && let Err(e) = self.host.require_api(kind.name(), 18)
        {
            return Ok(Err(to_wit(e)));
        }
        if kind == EventKind::DocumentChanged {
            return Ok(Err(wit::Error::Invalid(
                "document-changed is delivered only for paths named with subscribe-paths".into(),
            )));
        }
        if let Some(cap) = kind.capability()
            && let Err(e) = self.require(cap)
        {
            return Ok(Err(e));
        }
        self.host.subscribe(kind);
        Ok(Ok(()))
    }

    fn subscribe_paths(&mut self, kind: String, globs: Vec<String>) -> Fallible<()> {
        if let Err(e) = self.require(Capability::Events) {
            return Ok(Err(e));
        }
        if kind == EventKind::DocumentChanged.name() {
            if let Err(e) = self.host.require_api(&kind, 6) {
                return Ok(Err(to_wit(e)));
            }
            if let Err(e) = self.require(Capability::ProjectRead).and_then(|_| self.require(Capability::EditorRead)) {
                return Ok(Err(e));
            }
        }
        Ok(self.host.subscribe_paths(&kind, globs).map_err(to_wit))
    }

    fn subscribe_paths_with_options(
        &mut self,
        kind: String,
        options: bindings::openidea::plugin::events::SubscriptionOptions,
    ) -> Fallible<()> {
        if let Err(e) = self.require(Capability::Events) {
            return Ok(Err(e));
        }
        if let Err(e) = self.host.require_api("subscribe-paths-with-options", 18) {
            return Ok(Err(to_wit(e)));
        }
        if kind == EventKind::DocumentChanged.name() {
            if let Err(e) = self.host.require_api(&kind, 6) {
                return Ok(Err(to_wit(e)));
            }
            if let Err(e) = self.require(Capability::ProjectRead).and_then(|_| self.require(Capability::EditorRead)) {
                return Ok(Err(e));
            }
        }
        Ok(self.host.subscribe_paths_with_options(&kind, options.globs, options.debounce_ms).map_err(to_wit))
    }

    fn unsubscribe(&mut self, kind: String) -> wasmtime::Result<()> {
        self.host.unsubscribe(&kind);
        Ok(())
    }

    fn schedule(&mut self, id: String, after_ms: u32) -> Fallible<()> {
        if let Err(e) = self.host.require_api("events.schedule", 21) {
            return Ok(Err(to_wit(e)));
        }
        if id.is_empty() || id.len() > 128 || id.chars().any(char::is_control) {
            return Ok(Err(wit::Error::Invalid("timer id must be 1-128 bytes without control characters".into())));
        }
        if !(MIN_TIMER_MS..=MAX_TIMER_MS).contains(&after_ms) {
            return Ok(Err(wit::Error::Invalid(format!(
                "a timer fires {MIN_TIMER_MS} ms to {MAX_TIMER_MS} ms from now"
            ))));
        }
        let client = self.client().map(str::to_owned);
        Ok(self
            .host
            .schedule(client.as_deref(), &id, std::time::Duration::from_millis(u64::from(after_ms)))
            .map_err(to_wit))
    }

    fn cancel_schedule(&mut self, id: String) -> wasmtime::Result<()> {
        if self.host.require_api("events.schedule", 21).is_ok() {
            self.host.cancel_schedule(&id);
        }
        Ok(())
    }

    fn watch_paths(&mut self, paths: Vec<String>) -> Fallible<()> {
        if let Err(e) = self.require(Capability::Events) {
            return Ok(Err(e));
        }
        if let Err(e) = self.host.require_api("watch-paths", 18) {
            return Ok(Err(to_wit(e)));
        }
        let project = self.invocation.workspace_root.clone().filter(|root| self.host.projects().contains(root));
        let (Some(client), Some(project)) = (self.client().map(str::to_owned), project) else {
            return Ok(Err(wit::Error::Invalid("watch-paths needs a call that serves a window's project".into())));
        };
        if paths.len() > MAX_WATCHED_PATHS {
            return Ok(Err(wit::Error::Invalid(format!("at most {MAX_WATCHED_PATHS} watched paths"))));
        }
        let real_project = dunce::canonicalize(&project).unwrap_or_else(|_| project.clone());
        let mut resolved = Vec::with_capacity(paths.len());
        for path in &paths {
            let real = match self.granted_file(path) {
                Ok(real) => real,
                // A path that cannot be watched is `invalid`, as in the SDK's `MockHost`.
                Err(wit::Error::NotFound(m)) => return Ok(Err(wit::Error::Invalid(m))),
                Err(e) => return Ok(Err(e)),
            };
            if real.starts_with(&real_project) {
                return Ok(Err(wit::Error::Invalid(format!(
                    "{path} is inside the project: subscribe to files-changed for it"
                ))));
            }
            if !resolved.contains(&real) {
                resolved.push(real);
            }
        }
        if !resolved.is_empty() {
            self.host.subscribe(EventKind::WatchedFilesChanged);
        }
        Ok(self.host.watch_paths(&client, &project, resolved).map_err(to_wit))
    }
}

/// The most paths one plugin watches outside one project (`events.watch-paths`).
const MAX_WATCHED_PATHS: usize = 32;
/// Bounds of `events.schedule`: the event loop's own period, and a day.
const MIN_TIMER_MS: u32 = 250;
const MAX_TIMER_MS: u32 = 24 * 60 * 60 * 1000;

impl tasks::Host for StoreData {
    fn begin(&mut self, title: String, cancellable: bool) -> wasmtime::Result<Resource<TaskRes>> {
        let token = self.cancel.token();
        let id = self.host.task_begin(self.client(), clip(title, crate::runtime::MAX_TITLE), cancellable, token);
        self.open_tasks.push(id);
        // The call may now run for the background budget.
        self.renew_background(self.call_started);
        self.push(TaskRes { id })
    }
}

impl tasks::HostTask for StoreData {
    fn report(
        &mut self,
        this: Resource<TaskRes>,
        done: u32,
        total: Option<u32>,
        message: Option<String>,
    ) -> wasmtime::Result<()> {
        let id = self.table.get(&this)?.id;
        let now = Instant::now();
        // A task that is still reporting is still working: the call gets another
        // background budget, so long work isn't cut off at the first deadline
        // while a task that goes quiet still is.
        self.renew_background(now);
        // At most ~10 updates per second reach the UI.
        if self.last_report.is_none_or(|t| now.duration_since(t).as_millis() >= 100) || total.is_some_and(|t| done >= t)
        {
            self.last_report = Some(now);
            self.host.task_report(id, done, total, message.map(|m| clip(m, 256)));
        }
        Ok(())
    }

    fn is_cancelled(&mut self, this: Resource<TaskRes>) -> wasmtime::Result<bool> {
        let id = self.table.get(&this)?.id;
        // Asking whether to stop is the same sign of life as reporting is.
        self.renew_background(Instant::now());
        Ok(self.cancel.token().is_cancelled() || self.host.task_cancelled(id))
    }

    fn drop(&mut self, rep: Resource<TaskRes>) -> wasmtime::Result<()> {
        let id = self.table.delete(rep)?.id;
        self.open_tasks.retain(|t| *t != id);
        self.host.task_end(id);
        Ok(())
    }
}

/// Headroom reserved before `StoreData::deadline` so a timed-out host subprocess
/// or HTTP request can unwind as a recoverable `wit::Error` in guest code instead
/// of immediately tripping the Wasm epoch trap on re-entry.
const HOST_IO_UNWIND_GRACE: Duration = Duration::from_millis(250);

impl StoreData {
    /// Lets the running call reach `from` plus the background budget (the
    /// longer of it and what was left), so a task that keeps saying it is alive
    /// isn't cut off at the first deadline.
    fn renew_background(&mut self, from: Instant) {
        let extended = from + self.limits.background;
        if extended > self.deadline {
            self.deadline = extended;
            self.timeout = self.limits.background;
        }
        let scale = (self.limits.background.as_millis() / self.limits.timeout.as_millis().max(1)).max(1) as u64;
        self.active_fuel = self.limits.fuel.saturating_mul(scale);
    }

    /// What is left of the running call's wall-clock budget (host operations
    /// can't be interrupted by the epoch callback, so they get this as timeout).
    fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }

    /// Budget handed to a blocking host I/O call (`process.run`, `net.fetch`),
    /// leaving room before `self.deadline` when possible so a timed-out I/O call
    /// returns `Err` to the guest instead of trapping the Wasm instance.
    fn io_timeout(&self) -> Duration {
        let rem = self.remaining();
        if !self.host_io_grace_used && rem > HOST_IO_UNWIND_GRACE * 2 { rem - HOST_IO_UNWIND_GRACE } else { rem }
    }

    /// Grants at most one short unwind window per call when a blocking host I/O
    /// call failed at or near `self.deadline` without caller cancellation. An
    /// error well before the deadline leaves the window for a later call.
    fn grant_io_error_grace(&mut self) {
        if self.host_io_grace_used || self.cancel.is_set() {
            return;
        }
        let min_deadline = Instant::now() + HOST_IO_UNWIND_GRACE;
        if min_deadline > self.deadline {
            self.deadline = min_deadline;
            self.host_io_grace_used = true;
        }
    }
}

impl diagnostics::Host for StoreData {
    fn problems(&mut self, path: Option<String>) -> Fallible<Vec<diagnostics::FileProblems>> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        if self.client().is_none() {
            return Ok(Err(wit::Error::Invalid("requires an invoking window".into())));
        }
        let real = match path {
            None => None,
            Some(path) => {
                let Some(root) = self.invocation.workspace_root.as_ref() else {
                    return Ok(Err(wit::Error::Invalid("no project in this window".into())));
                };
                match sandbox::resolve_new_in_root(root, &path) {
                    Ok(p) => Some(p),
                    Err(e) => return Ok(Err(wit::Error::Invalid(e))),
                }
            }
        };
        Ok(self
            .host
            .problems(self.client().unwrap(), real.as_deref())
            .map(|v| {
                v.into_iter()
                    .map(|f| diagnostics::FileProblems {
                        path: f.path,
                        source: f.source,
                        diagnostics: f.diagnostics.into_iter().map(diagnostic_to_wit).collect(),
                    })
                    .collect()
            })
            .map_err(to_wit))
    }

    fn publish(&mut self, path: String, items: Vec<diagnostics::Diagnostic>) -> Fallible<()> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        let items = diagnostics_from_wit(items, &self.plugin_id);
        Ok(self.host.publish_diagnostics(Path::new(&path), items).map_err(to_wit))
    }
}

fn body_contains_secret_placeholder(body: Option<&[u8]>) -> bool {
    body.and_then(|bytes| std::str::from_utf8(bytes).ok()).is_some_and(|text| text.contains("{{secret:"))
}

impl StoreData {
    /// The host request for `req` once its grants (asking under `net:ask`),
    /// secrets and body size are checked: shared by `fetch` and `fetch-stream`.
    fn net_request(&mut self, req: net::Request) -> Result<HttpRequest, wit::Error> {
        let capability = net_capability(&req.url).map_err(wit::Error::Invalid)?;
        let mut grants = self.granted.clone();
        if let Err(e) = self.require(capability.clone()) {
            // `net:ask`: an HTTPS (or loopback) host the manifest does not list
            // may ask the user — commands and view actions from a window only. Plain
            // HTTP elsewhere always needs `net.http:<host>`.
            let askable =
                matches!(&capability, Capability::Net(_)) && self.granted.iter().any(|g| g.covers(&Capability::NetAsk));
            let allowed = match &capability {
                // A cancelled or failed question is not a refusal.
                Capability::Net(host) if askable => self.ask_net(host)?.is_some(),
                _ => false,
            };
            if !allowed {
                return Err(e);
            }
            grants.push(capability.clone());
        }
        if req.body.as_ref().is_some_and(|b| b.len() > MAX_REQUEST_BODY) {
            return Err(wit::Error::Invalid("request body larger than 8 MiB".into()));
        }
        if req.headers.iter().any(|h| h.value.contains("{{secret:"))
            || (self.host.require_api("net.request body secrets", 23).is_ok()
                && body_contains_secret_placeholder(req.body.as_deref()))
        {
            self.require(Capability::Secrets)?;
        }
        let wanted = Duration::from_millis(u64::from(req.timeout_ms.unwrap_or(30_000)));
        Ok(HttpRequest {
            method: req.method,
            url: req.url,
            headers: req.headers.into_iter().map(|h| (h.name, h.value)).collect(),
            body: req.body,
            timeout: wanted.min(self.io_timeout()),
            grants,
        })
    }
}

impl net::Host for StoreData {
    fn fetch(&mut self, req: net::Request) -> Fallible<net::Response> {
        let request = match self.net_request(req) {
            Ok(request) => request,
            Err(e) => return Ok(Err(e)),
        };
        let token = self.cancel.token();
        let outcome = self.host.fetch(request, &token);
        if outcome.is_err() {
            self.grant_io_error_grace();
        }
        Ok(outcome
            .map(|r| net::Response {
                status: r.status,
                headers: r.headers.into_iter().map(|(name, value)| net::Header { name, value }).collect(),
                body: r.body,
            })
            .map_err(to_wit))
    }

    fn fetch_stream(&mut self, req: net::Request) -> Fallible<Resource<ResponseStreamRes>> {
        let request = match self.net_request(req) {
            Ok(request) => request,
            Err(e) => return Ok(Err(e)),
        };
        let token = self.cancel.token();
        match self.host.fetch_stream(request, &token) {
            Ok(head) => self
                .push(ResponseStreamRes {
                    id: head.id,
                    status: head.status,
                    headers: head.headers,
                    host: self.host.clone(),
                })
                .map(Ok),
            Err(e) => {
                self.grant_io_error_grace();
                Ok(Err(to_wit(e)))
            }
        }
    }

    fn websocket_connect(
        &mut self,
        project: Resource<ProjectRes>,
        req: net::WebsocketRequest,
    ) -> Fallible<Resource<WebSocketRes>> {
        let capability = match crate::types::websocket_capability(&req.url) {
            Ok(capability) => capability,
            Err(error) => return Ok(Err(wit::Error::Invalid(error))),
        };
        if let Err(error) = self.require(capability) {
            return Ok(Err(error));
        }
        if req.headers.iter().any(|header| header.value.contains("{{secret:"))
            && let Err(error) = self.require(Capability::Secrets)
        {
            return Ok(Err(error));
        }
        let request = crate::WebSocketRequest {
            url: req.url,
            headers: req.headers.into_iter().map(|header| (header.name, header.value)).collect(),
            subprotocol: req.subprotocol,
        };
        let root = self.table.get(&project)?.root.clone();
        let timeout = WEBSOCKET_HANDSHAKE_TIMEOUT.min(self.io_timeout());
        match self.host.websocket_connect(&root, request, timeout) {
            Ok(id) => self.push(WebSocketRes { id, host: self.host.clone() }).map(Ok),
            Err(error) => {
                self.grant_io_error_grace();
                Ok(Err(to_wit(error)))
            }
        }
    }
}

impl net::HostWebsocket for StoreData {
    fn id(&mut self, this: Resource<WebSocketRes>) -> wasmtime::Result<u64> {
        Ok(self.table.get(&this)?.id)
    }

    fn send(&mut self, this: Resource<WebSocketRes>, bytes: Vec<u8>) -> Fallible<()> {
        let id = self.table.get(&this)?.id;
        Ok(self.host.websocket_send(id, bytes).map_err(to_wit))
    }

    fn drain(&mut self, this: Resource<WebSocketRes>, limit: u32) -> Fallible<net::WebsocketBatch> {
        let id = self.table.get(&this)?.id;
        Ok(self
            .host
            .websocket_drain(id, limit as usize)
            .map(|batch| net::WebsocketBatch { messages: batch.messages, closed: batch.closed })
            .map_err(to_wit))
    }

    fn close(&mut self, this: Resource<WebSocketRes>) -> Fallible<()> {
        let id = self.table.get(&this)?.id;
        self.host.websocket_close(id);
        Ok(Ok(()))
    }

    fn drop(&mut self, this: Resource<WebSocketRes>) -> wasmtime::Result<()> {
        self.table.delete(this)?;
        Ok(())
    }
}

impl net::HostResponseStream for StoreData {
    fn status(&mut self, this: Resource<ResponseStreamRes>) -> wasmtime::Result<u16> {
        Ok(self.table.get(&this)?.status)
    }

    fn headers(&mut self, this: Resource<ResponseStreamRes>) -> wasmtime::Result<Vec<net::Header>> {
        let stream = self.table.get(&this)?;
        Ok(stream
            .headers
            .iter()
            .map(|(name, value)| net::Header { name: name.clone(), value: value.clone() })
            .collect())
    }

    fn read(&mut self, this: Resource<ResponseStreamRes>, max_bytes: u32, timeout_ms: u32) -> Fallible<net::BodyChunk> {
        let id = self.table.get(&this)?.id;
        let timeout = Duration::from_millis(u64::from(timeout_ms)).min(self.io_timeout());
        let max = (max_bytes as usize).min(1 << 20);
        let outcome = self.host.http_stream_read(id, max, timeout, &self.cancel.token());
        if outcome.is_err() {
            self.grant_io_error_grace();
        }
        Ok(outcome.map(|(bytes, done)| net::BodyChunk { bytes, done }).map_err(to_wit))
    }

    fn close(&mut self, this: Resource<ResponseStreamRes>) -> wasmtime::Result<()> {
        let id = self.table.get(&this)?.id;
        self.host.http_stream_close(id);
        Ok(())
    }

    fn drop(&mut self, this: Resource<ResponseStreamRes>) -> wasmtime::Result<()> {
        self.table.delete(this)?;
        Ok(())
    }
}

impl secrets::Host for StoreData {
    fn set(&mut self, name: String, value: String) -> Fallible<()> {
        if let Err(e) = self.require(Capability::Secrets) {
            return Ok(Err(e));
        }
        if name.len() > 128 || value.len() > 64 << 10 {
            return Ok(Err(wit::Error::Invalid("secret name or value too long".into())));
        }
        Ok(self.host.secret_set(&name, Some(&value)).map_err(to_wit))
    }
    fn delete(&mut self, name: String) -> Fallible<()> {
        if let Err(e) = self.require(Capability::Secrets) {
            return Ok(Err(e));
        }
        Ok(self.host.secret_set(&name, None).map_err(to_wit))
    }
    fn is_set(&mut self, name: String) -> wasmtime::Result<bool> {
        Ok(self.granted.iter().any(|g| g.covers(&Capability::Secrets)) && self.host.secret_is_set(&name))
    }
}

impl StoreData {
    /// The `command` of `process.run-command` / `process.start`, checked: the
    /// program is the one the user approved, the sizes stay in the limits.
    fn command(&self, cmd: process::Command) -> Result<ProcessCommand, wit::Error> {
        self.require(Capability::Process(cmd.program.clone()))?;
        if cmd.args.len() > MAX_ARGS || cmd.args.iter().any(|a| a.len() > MAX_ARG_BYTES) {
            return Err(wit::Error::Invalid(format!("at most {MAX_ARGS} arguments of at most {MAX_ARG_BYTES} bytes")));
        }
        if cmd.env.len() > MAX_ENV {
            return Err(wit::Error::Invalid(format!("at most {MAX_ENV} environment variables")));
        }
        for (name, value) in &cmd.env {
            if name.is_empty() || name.len() > MAX_ENV_NAME || name.contains(['=', '\0']) {
                return Err(wit::Error::Invalid(format!("{name:?} is not an environment variable name")));
            }
            if ide_extension::is_code_injection_env(name) {
                return Err(wit::Error::Invalid(format!("{name:?} cannot be set by a plugin")));
            }
            if value.len() > MAX_ENV_VALUE || value.contains('\0') {
                return Err(wit::Error::Invalid(format!("the value of {name:?} is too long or holds a NUL")));
            }
        }
        Ok(ProcessCommand {
            program: cmd.program,
            args: cmd.args,
            env: cmd.env,
            approval_root: self.invocation.workspace_root.clone(),
        })
    }

    /// The project a call runs in, when it named one.
    fn cwd_of(&self, cwd: Option<Resource<ProjectRes>>) -> wasmtime::Result<Option<PathBuf>> {
        Ok(match &cwd {
            Some(p) => Some(self.table.get(p)?.root.clone()),
            None => None,
        })
    }
}

fn to_chunk(chunk: ProcessChunk) -> process::Chunk {
    process::Chunk { stdout: chunk.stdout, stderr: chunk.stderr, status: chunk.status }
}

fn to_output(output: crate::types::ProcessOutput) -> process::Output {
    process::Output { status: output.status, stdout: output.stdout, stderr: output.stderr }
}

fn to_process_options(opts: process::ProcessOptions) -> crate::types::ProcessOptions {
    crate::types::ProcessOptions { max_output_bytes: opts.max_output_bytes, buffer_bytes: opts.buffer_bytes }
}

impl process::Host for StoreData {
    fn run(
        &mut self,
        program: String,
        args: Vec<String>,
        cwd: Option<Resource<ProjectRes>>,
        stdin: Option<String>,
    ) -> Fallible<process::Output> {
        let cmd = match self.command(process::Command { program, args, env: Vec::new() }) {
            Ok(cmd) => cmd,
            Err(e) => return Ok(Err(e)),
        };
        let cwd = self.cwd_of(cwd)?;
        let token = self.cancel.token();
        let timeout = self.io_timeout();
        let outcome = self.host.run_process(cmd, cwd.as_deref(), stdin, &token, timeout);
        if outcome.is_err() {
            self.grant_io_error_grace();
        }
        Ok(outcome.map(to_output).map_err(to_wit))
    }

    fn run_command(
        &mut self,
        cmd: process::Command,
        cwd: Option<Resource<ProjectRes>>,
        stdin: Option<String>,
    ) -> Fallible<process::Output> {
        let cmd = match self.command(cmd) {
            Ok(cmd) => cmd,
            Err(e) => return Ok(Err(e)),
        };
        let cwd = self.cwd_of(cwd)?;
        let token = self.cancel.token();
        let timeout = self.io_timeout();
        let outcome = self.host.run_process(cmd, cwd.as_deref(), stdin, &token, timeout);
        if outcome.is_err() {
            self.grant_io_error_grace();
        }
        Ok(outcome.map(to_output).map_err(to_wit))
    }

    fn start(&mut self, cmd: process::Command, cwd: Option<Resource<ProjectRes>>) -> Fallible<Resource<ChildRes>> {
        let cmd = match self.command(cmd) {
            Ok(cmd) => cmd,
            Err(e) => return Ok(Err(e)),
        };
        let cwd = self.cwd_of(cwd)?;
        let id = match self.host.start_process(cmd, cwd.as_deref(), self.invocation.client.as_deref()) {
            Ok(id) => id,
            Err(e) => return Ok(Err(to_wit(e))),
        };
        self.push(ChildRes { id, host: self.host.clone() }).map(Ok)
    }

    fn run_captured(
        &mut self,
        cmd: process::Command,
        cwd: Option<Resource<ProjectRes>>,
        stdin: Option<String>,
        options: Option<process::ProcessOptions>,
    ) -> Fallible<process::Output> {
        let cmd = match self.command(cmd) {
            Ok(cmd) => cmd,
            Err(e) => return Ok(Err(e)),
        };
        let cwd = self.cwd_of(cwd)?;
        let token = self.cancel.token();
        let timeout = self.io_timeout();
        let opts = options.map(to_process_options);
        let outcome = self.host.run_process_with_options(cmd, cwd.as_deref(), stdin, &token, timeout, opts);
        if outcome.is_err() {
            self.grant_io_error_grace();
        }
        Ok(outcome.map(to_output).map_err(to_wit))
    }

    fn start_stream(
        &mut self,
        cmd: process::Command,
        cwd: Option<Resource<ProjectRes>>,
        options: Option<process::ProcessOptions>,
    ) -> Fallible<Resource<ChildRes>> {
        let cmd = match self.command(cmd) {
            Ok(cmd) => cmd,
            Err(e) => return Ok(Err(e)),
        };
        let cwd = self.cwd_of(cwd)?;
        let opts = options.map(to_process_options);
        let id = match self.host.start_process_stream(cmd, cwd.as_deref(), self.invocation.client.as_deref(), opts) {
            Ok(id) => id,
            Err(e) => return Ok(Err(to_wit(e))),
        };
        self.push(ChildRes { id, host: self.host.clone() }).map(Ok)
    }
}

impl process::HostChild for StoreData {
    fn poll(&mut self, this: Resource<ChildRes>, max_bytes: u32) -> Fallible<process::Chunk> {
        let id = self.table.get(&this)?.id;
        let max = (max_bytes as usize).min(MAX_CHUNK);
        Ok(self.host.poll_process(id, max).map(to_chunk).map_err(to_wit))
    }

    fn wait(&mut self, this: Resource<ChildRes>, timeout_ms: u32) -> Fallible<process::Chunk> {
        let id = self.table.get(&this)?.id;
        let timeout = Duration::from_millis(u64::from(timeout_ms)).min(self.remaining());
        let token = self.cancel.token();
        Ok(self.host.wait_process(id, MAX_CHUNK, timeout, &token).map(to_chunk).map_err(to_wit))
    }

    fn write(&mut self, this: Resource<ChildRes>, text: String) -> Fallible<()> {
        if text.len() > MAX_STDIN_BYTES {
            return Ok(Err(wit::Error::Invalid(format!("at most {MAX_STDIN_BYTES} bytes at a time"))));
        }
        let id = self.table.get(&this)?.id;
        Ok(self.host.write_process(id, &text, &self.cancel.token(), self.remaining()).map_err(to_wit))
    }

    fn close_stdin(&mut self, this: Resource<ChildRes>) -> Fallible<()> {
        let id = self.table.get(&this)?.id;
        Ok(self.host.close_process_stdin(id).map_err(to_wit))
    }

    fn kill(&mut self, this: Resource<ChildRes>) -> Fallible<()> {
        let id = self.table.get(&this)?.id;
        Ok(self.host.kill_process(id).map_err(to_wit))
    }

    fn drop(&mut self, rep: Resource<ChildRes>) -> wasmtime::Result<()> {
        self.table.delete(rep)?;
        Ok(())
    }
}

impl StoreData {
    fn request_revision_comparison(&self, comparison: views::RevisionComparison) -> Fallible<()> {
        if let Err(e) = self.require_window().and_then(|()| self.require(Capability::VcsRead)) {
            return Ok(Err(e));
        }
        if let Err(e) = self.host.require_api("views.open-revision-comparison", 21) {
            return Ok(Err(to_wit(e)));
        }
        Ok(self
            .host
            .open_revision_comparison(
                &self.invocation,
                crate::RevisionComparison {
                    repository: comparison.repository,
                    left: comparison.left,
                    right: comparison.right,
                    left_label: comparison.left_label,
                    right_label: comparison.right_label,
                },
                &self.cancel.token(),
                self.remaining(),
            )
            .map_err(to_wit))
    }

    fn open_keyed_terminal(
        &mut self,
        key: String,
        title: String,
        cmd: process::Command,
        cwd: Option<String>,
    ) -> Fallible<String> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        let cmd = match self.command(cmd) {
            Ok(cmd) => cmd,
            Err(e) => return Ok(Err(e)),
        };
        Ok(self
            .host
            .open_terminal_session(
                self.invocation.client.as_deref().unwrap(),
                key,
                title,
                cmd,
                cwd,
                &self.cancel.token(),
                self.remaining(),
            )
            .map_err(to_wit))
    }
}

/// Validates and normalizes a plugin view stripe badge (API 1.21).
/// Text is limited to 4 characters with no control characters; `None`, `""`,
/// whitespace-only, or `"0"` clears the badge; numeric strings above 99 render as `"99+"`.
pub fn normalize_view_badge(badge: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = badge else {
        return Ok(None);
    };
    if raw.chars().count() > 4 {
        return Err("view badge is limited to 4 characters".into());
    }
    if raw.chars().any(char::is_control) {
        return Err("view badge must not contain control characters".into());
    }
    let text = raw.trim();
    if text.is_empty() {
        return Ok(None);
    }
    if text.bytes().all(|b| b.is_ascii_digit()) {
        let count: u32 = text.parse().unwrap_or(u32::MAX);
        if count == 0 {
            return Ok(None);
        }
        return Ok(Some(if count > 99 { "99+".to_owned() } else { count.to_string() }));
    }
    Ok(Some(text.to_owned()))
}

const MAX_WEB_TAB_KEY: usize = 128;
const MAX_WEB_TAB_TITLE: usize = 256;
const MAX_WEB_TAB_ICON: usize = 128;
const MAX_WEB_TAB_ICON_PATH: usize = 256;
const MAX_WEB_TAB_ICON_DATA_BYTES: usize = 32 << 10;
const MAX_WEB_TAB_ICON_DIM: u32 = 256;
const MAX_WEB_TAB_TOOLTIP: usize = 128;
const MAX_WEB_TAB_PARAMS: usize = 256 << 10;

/// Returns `true` when `icon` names a package `.svg` path rather than a built-in icon name.
pub fn is_web_tab_svg_path(icon: &str) -> bool {
    icon.ends_with(".svg")
}

/// Validates a plugin web tab key (API 1.23): 1–128 bytes with no control characters.
pub fn validate_web_tab_key(key: &str) -> Result<(), String> {
    if key.trim().is_empty() || key.len() > MAX_WEB_TAB_KEY || key.chars().any(char::is_control) {
        return Err(format!("web tab key is 1–{MAX_WEB_TAB_KEY} bytes without control characters"));
    }
    Ok(())
}

fn validate_single_line(value: &str, name: &str, max: usize, allow_empty: bool) -> Result<(), String> {
    if value.len() > max || value.chars().any(char::is_control) {
        return Err(format!("web tab {name} is up to {max} bytes without control characters"));
    }
    if !allow_empty && value.trim().is_empty() {
        return Err(format!("web tab {name} must not be empty"));
    }
    Ok(())
}

fn validate_web_tab_icon(icon: &str, allow_empty: bool) -> Result<(), String> {
    if allow_empty && icon.is_empty() {
        return Ok(());
    }
    if icon.trim().is_empty() || icon.chars().any(char::is_control) {
        return Err("web tab icon must be a non-empty built-in icon name or relative package .svg path".into());
    }
    if icon.contains('/') || icon.contains('\\') || icon.contains('.') || icon.contains(':') {
        if icon.len() > MAX_WEB_TAB_ICON_PATH {
            return Err(format!("web tab icon path is up to {MAX_WEB_TAB_ICON_PATH} bytes"));
        }
        if !icon.ends_with(".svg") || icon.contains('\\') || icon.contains(':') {
            return Err("web tab icon must be a built-in icon name or a relative package .svg path".into());
        }
        ide_extension::check_relative(Path::new(icon), "web tab icon")?;
        return Ok(());
    }
    if icon.len() > MAX_WEB_TAB_ICON {
        return Err(format!("web tab icon is up to {MAX_WEB_TAB_ICON} bytes without control characters"));
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RasterFormat {
    Png,
    Jpeg,
    Gif,
    Webp,
}

fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn decode_base64_strict(payload: &str, max_bytes: usize) -> Option<Vec<u8>> {
    let bytes = payload.as_bytes();
    if bytes.len() < 4 || !bytes.len().is_multiple_of(4) {
        return None;
    }
    let pad = bytes.iter().rev().take_while(|&&b| b == b'=').count();
    if pad > 2 {
        return None;
    }
    let decoded_len = (bytes.len() / 4) * 3 - pad;
    if decoded_len == 0 || decoded_len > max_bytes {
        return None;
    }
    let mut out = Vec::with_capacity(decoded_len);
    for (idx, chunk) in bytes.as_chunks::<4>().0.iter().enumerate() {
        let is_last = (idx + 1) * 4 == bytes.len();
        let v0 = b64_val(chunk[0])?;
        let v1 = b64_val(chunk[1])?;
        if is_last && pad == 2 {
            if chunk[2] != b'=' || chunk[3] != b'=' || (v1 & 0x0f) != 0 {
                return None;
            }
            out.push((v0 << 2) | (v1 >> 4));
        } else if is_last && pad == 1 {
            let v2 = b64_val(chunk[2])?;
            if chunk[3] != b'=' || (v2 & 0x03) != 0 {
                return None;
            }
            out.push((v0 << 2) | (v1 >> 4));
            out.push((v1 << 4) | (v2 >> 2));
        } else {
            let v2 = b64_val(chunk[2])?;
            let v3 = b64_val(chunk[3])?;
            out.push((v0 << 2) | (v1 >> 4));
            out.push((v1 << 4) | (v2 >> 2));
            out.push((v2 << 6) | v3);
        }
    }
    Some(out)
}

fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in data {
        crc ^= u32::from(b);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

fn png_expected_raw_len(w: u32, h: u32, bit_depth: u8, color_type: u8, interlace: u8) -> Option<usize> {
    let channels: u32 = match color_type {
        0 | 3 => 1,
        2 => 3,
        4 => 2,
        6 => 4,
        _ => return None,
    };
    let bpp = channels.checked_mul(u32::from(bit_depth))?;
    let pass_len = |pw: u32, ph: u32| -> Option<usize> {
        if pw == 0 || ph == 0 {
            return Some(0);
        }
        let row_bytes = usize::try_from(pw.checked_mul(bpp)?.div_ceil(8)).ok()?;
        let stride = row_bytes.checked_add(1)?;
        usize::try_from(ph).ok()?.checked_mul(stride)
    };
    if interlace == 0 {
        pass_len(w, h)
    } else if interlace == 1 {
        const ADAM7: [(u32, u32, u32, u32); 7] =
            [(0, 8, 0, 8), (4, 8, 0, 8), (0, 4, 4, 8), (2, 4, 0, 4), (0, 2, 2, 4), (1, 2, 0, 2), (0, 1, 1, 2)];
        let mut total = 0usize;
        for (x0, dx, y0, dy) in ADAM7 {
            let pw = if w > x0 { (w - 1 - x0) / dx + 1 } else { 0 };
            let ph = if h > y0 { (h - 1 - y0) / dy + 1 } else { 0 };
            total = total.checked_add(pass_len(pw, ph)?)?;
        }
        Some(total)
    } else {
        None
    }
}

fn validate_png_scanline_filters(raw: &[u8], w: u32, h: u32, bit_depth: u8, color_type: u8, interlace: u8) -> bool {
    let channels: u32 = match color_type {
        0 | 3 => 1,
        2 => 3,
        4 => 2,
        6 => 4,
        _ => return false,
    };
    let bpp = channels * u32::from(bit_depth);
    let check_pass = |slice: &[u8], pw: u32, ph: u32| -> Option<usize> {
        if pw == 0 || ph == 0 {
            return Some(0);
        }
        let stride = ((pw * bpp).div_ceil(8) as usize) + 1;
        let len = (ph as usize).checked_mul(stride)?;
        if len > slice.len() {
            return None;
        }
        for row in 0..(ph as usize) {
            if slice[row * stride] > 4 {
                return None;
            }
        }
        Some(len)
    };
    if interlace == 0 {
        check_pass(raw, w, h) == Some(raw.len())
    } else {
        const ADAM7: [(u32, u32, u32, u32); 7] =
            [(0, 8, 0, 8), (4, 8, 0, 8), (0, 4, 4, 8), (2, 4, 0, 4), (0, 2, 2, 4), (1, 2, 0, 2), (0, 1, 1, 2)];
        let mut pos = 0usize;
        for (x0, dx, y0, dy) in ADAM7 {
            let pw = if w > x0 { (w - 1 - x0) / dx + 1 } else { 0 };
            let ph = if h > y0 { (h - 1 - y0) / dy + 1 } else { 0 };
            let Some(used) = check_pass(&raw[pos..], pw, ph) else {
                return false;
            };
            pos += used;
        }
        pos == raw.len()
    }
}

fn verify_gif_lzw(min_code_size: u8, data: &[u8], expected_pixels: usize) -> bool {
    if !(2..=8).contains(&min_code_size) || data.is_empty() || expected_pixels == 0 {
        return false;
    }
    let clear = 1u16 << min_code_size;
    let eoi = clear + 1;
    let mut code_size = u32::from(min_code_size) + 1;
    let mut next_code = eoi + 1;
    let mut prev_code: Option<u16> = None;
    let mut lens = vec![0u32; 4096];
    for slot in lens.iter_mut().take(usize::from(clear)) {
        *slot = 1;
    }
    let mut bit_buf = 0u64;
    let mut bit_count = 0u32;
    let mut pos = 0usize;
    let mut pixels = 0usize;

    loop {
        while bit_count < code_size {
            if pos >= data.len() {
                return pixels >= expected_pixels;
            }
            bit_buf |= u64::from(data[pos]) << bit_count;
            bit_count += 8;
            pos += 1;
        }
        let code = (bit_buf & ((1u64 << code_size) - 1)) as u16;
        bit_buf >>= code_size;
        bit_count -= code_size;

        if code == clear {
            code_size = u32::from(min_code_size) + 1;
            next_code = eoi + 1;
            prev_code = None;
            continue;
        }
        if code == eoi {
            return pixels >= expected_pixels;
        }
        if code > next_code {
            return false;
        }
        let emitted = if code < next_code {
            let len = lens[usize::from(code)];
            if len == 0 {
                return false;
            }
            len
        } else {
            let Some(prev) = prev_code else {
                return false;
            };
            lens[usize::from(prev)].checked_add(1).unwrap_or(0)
        };
        if emitted == 0 {
            return false;
        }
        pixels = pixels.saturating_add(emitted as usize);
        if pixels > expected_pixels {
            return false;
        }
        if let Some(prev) = prev_code
            && next_code < 4096
        {
            lens[usize::from(next_code)] = lens[usize::from(prev)].saturating_add(1);
            next_code += 1;
            if next_code == (1u16 << code_size) && code_size < 12 {
                code_size += 1;
            }
        }
        prev_code = Some(code);
        if pixels == expected_pixels {
            return true;
        }
    }
}

fn skip_gif_sub_blocks(bytes: &[u8], mut i: usize) -> Option<usize> {
    loop {
        if i >= bytes.len() {
            return None;
        }
        let len = usize::from(bytes[i]);
        i += 1;
        if len == 0 {
            return Some(i);
        }
        i = i.checked_add(len)?;
        if i > bytes.len() {
            return None;
        }
    }
}

fn validate_vp8_payload(payload: &[u8]) -> Option<(u32, u32)> {
    if payload.len() < 10 || (payload[0] & 1) != 0 || payload[3..6] != [0x9d, 0x01, 0x2a] {
        return None;
    }
    let first_part_len =
        ((u32::from(payload[0]) | (u32::from(payload[1]) << 8) | (u32::from(payload[2]) << 16)) >> 5) as usize;
    if first_part_len == 0 || 10usize.checked_add(first_part_len).is_none_or(|end| end > payload.len()) {
        return None;
    }
    let w = u32::from(u16::from_le_bytes([payload[6], payload[7]]) & 0x3fff);
    let h = u32::from(u16::from_le_bytes([payload[8], payload[9]]) & 0x3fff);
    Some((w, h))
}

fn validate_vp8l_payload(payload: &[u8]) -> Option<(u32, u32)> {
    if payload.len() <= 5 || payload[0] != 0x2f {
        return None;
    }
    let bits = u32::from_le_bytes(payload[1..5].try_into().ok()?);
    if ((bits >> 29) & 0x7) != 0 {
        return None;
    }
    let w = (bits & 0x3fff) + 1;
    let h = ((bits >> 14) & 0x3fff) + 1;
    Some((w, h))
}

fn parse_raster_dimensions(format: RasterFormat, bytes: &[u8]) -> Option<(u32, u32)> {
    match format {
        RasterFormat::Png => {
            use std::io::Read as _;
            if bytes.len() < 33 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
                return None;
            }
            let ihdr_len = u32::from_be_bytes(bytes[8..12].try_into().ok()?);
            if ihdr_len != 13 || &bytes[12..16] != b"IHDR" {
                return None;
            }
            let ihdr_crc = u32::from_be_bytes(bytes[29..33].try_into().ok()?);
            if crc32_ieee(&bytes[12..29]) != ihdr_crc {
                return None;
            }
            let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
            let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
            let bit_depth = bytes[24];
            let color_type = bytes[25];
            let valid_depth =
                matches!((bit_depth, color_type), (1 | 2 | 4 | 8 | 16, 0) | (8 | 16, 2 | 4 | 6) | (1 | 2 | 4 | 8, 3));
            let interlace = bytes[28];
            if !valid_depth || bytes[26] != 0 || bytes[27] != 0 || !matches!(interlace, 0 | 1) {
                return None;
            }
            let mut offset = 33usize;
            let mut seen_plte = false;
            let mut seen_idat = false;
            let mut idat_ended = false;
            let mut seen_iend = false;
            let mut idat = Vec::new();
            while offset < bytes.len() {
                if offset + 12 > bytes.len() {
                    return None;
                }
                let chunk_len = u32::from_be_bytes(bytes[offset..offset + 4].try_into().ok()?) as usize;
                let chunk_type = &bytes[offset + 4..offset + 8];
                if !chunk_type.iter().all(u8::is_ascii_alphabetic) {
                    return None;
                }
                let data_end = offset.checked_add(8)?.checked_add(chunk_len)?;
                let next = data_end.checked_add(4)?;
                if next > bytes.len() {
                    return None;
                }
                let stored_crc = u32::from_be_bytes(bytes[data_end..next].try_into().ok()?);
                if crc32_ieee(&bytes[offset + 4..data_end]) != stored_crc {
                    return None;
                }
                let chunk_data = &bytes[offset + 8..data_end];
                if chunk_type == b"PLTE" {
                    if seen_idat || chunk_len == 0 || chunk_len > 768 || !chunk_len.is_multiple_of(3) {
                        return None;
                    }
                    seen_plte = true;
                } else if chunk_type == b"IDAT" {
                    if idat_ended {
                        return None;
                    }
                    seen_idat = true;
                    idat.extend_from_slice(chunk_data);
                } else {
                    if seen_idat {
                        idat_ended = true;
                    }
                    if chunk_type == b"IEND" {
                        if chunk_len != 0 || next != bytes.len() {
                            return None;
                        }
                        seen_iend = true;
                        break;
                    }
                }
                offset = next;
            }
            if !seen_idat || !seen_iend || idat.len() < 6 || (color_type == 3 && !seen_plte) {
                return None;
            }
            // Bounds-check dimensions before allocating decompression buffer.
            if w == 0 || h == 0 || w > MAX_WEB_TAB_ICON_DIM || h > MAX_WEB_TAB_ICON_DIM {
                return Some((w, h));
            }
            let expected = png_expected_raw_len(w, h, bit_depth, color_type, interlace)?;
            let mut raw = Vec::with_capacity(expected);
            let mut decoder = flate2::read::ZlibDecoder::new(idat.as_slice()).take(expected as u64 + 1);
            decoder.read_to_end(&mut raw).ok()?;
            if raw.len() != expected || !validate_png_scanline_filters(&raw, w, h, bit_depth, color_type, interlace) {
                return None;
            }
            Some((w, h))
        }
        RasterFormat::Gif => {
            if bytes.len() < 14 || (&bytes[..6] != b"GIF87a" && &bytes[..6] != b"GIF89a") || bytes.last() != Some(&0x3b)
            {
                return None;
            }
            let w = u32::from(u16::from_le_bytes([bytes[6], bytes[7]]));
            let h = u32::from(u16::from_le_bytes([bytes[8], bytes[9]]));
            let packed = bytes[10];
            let gct_bytes = if (packed & 0x80) != 0 { 3usize << ((packed & 0x07) + 1) } else { 0 };
            let mut i = 13usize.checked_add(gct_bytes)?;
            if i >= bytes.len() {
                return None;
            }
            if w == 0 || h == 0 || w > MAX_WEB_TAB_ICON_DIM || h > MAX_WEB_TAB_ICON_DIM {
                return Some((w, h));
            }
            let mut frames = 0usize;
            while i < bytes.len() {
                match bytes[i] {
                    0x21 => {
                        if i + 2 > bytes.len() {
                            return None;
                        }
                        i = skip_gif_sub_blocks(bytes, i + 2)?;
                    }
                    0x2c => {
                        if i + 10 > bytes.len() {
                            return None;
                        }
                        let left = u32::from(u16::from_le_bytes([bytes[i + 1], bytes[i + 2]]));
                        let top = u32::from(u16::from_le_bytes([bytes[i + 3], bytes[i + 4]]));
                        let iw = u32::from(u16::from_le_bytes([bytes[i + 5], bytes[i + 6]]));
                        let ih = u32::from(u16::from_le_bytes([bytes[i + 7], bytes[i + 8]]));
                        let img_packed = bytes[i + 9];
                        if iw == 0
                            || ih == 0
                            || left.checked_add(iw).is_none_or(|end| end > w)
                            || top.checked_add(ih).is_none_or(|end| end > h)
                        {
                            return None;
                        }
                        i += 10;
                        if (img_packed & 0x80) != 0 {
                            let lct_bytes = 3usize << ((img_packed & 0x07) + 1);
                            i = i.checked_add(lct_bytes)?;
                            if i >= bytes.len() {
                                return None;
                            }
                        }
                        if i >= bytes.len() {
                            return None;
                        }
                        let min_code_size = bytes[i];
                        i += 1;
                        let mut lzw = Vec::new();
                        loop {
                            if i >= bytes.len() {
                                return None;
                            }
                            let len = usize::from(bytes[i]);
                            i += 1;
                            if len == 0 {
                                break;
                            }
                            let end = i.checked_add(len)?;
                            if end > bytes.len() {
                                return None;
                            }
                            lzw.extend_from_slice(&bytes[i..end]);
                            i = end;
                        }
                        let expected_pixels = usize::try_from(iw.checked_mul(ih)?).ok()?;
                        if !verify_gif_lzw(min_code_size, &lzw, expected_pixels) {
                            return None;
                        }
                        frames += 1;
                    }
                    0x3b => {
                        return (frames > 0 && i + 1 == bytes.len()).then_some((w, h));
                    }
                    _ => return None,
                }
            }
            None
        }
        RasterFormat::Jpeg => {
            if bytes.len() < 16 || bytes[0] != 0xff || bytes[1] != 0xd8 {
                return None;
            }
            let mut dims = None;
            let mut sof_components = 0u8;
            let mut is_dct = false;
            let mut seen_dqt = false;
            let mut seen_sos = false;
            let mut i = 2usize;
            while i < bytes.len() {
                if bytes[i] != 0xff {
                    return None;
                }
                while i < bytes.len() && bytes[i] == 0xff {
                    i += 1;
                }
                if i >= bytes.len() {
                    return None;
                }
                let marker = bytes[i];
                i += 1;
                if marker == 0x00 {
                    return None;
                }
                if marker == 0xd9 {
                    return (seen_sos && i == bytes.len()).then_some(dims).flatten();
                }
                if marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
                    continue;
                }
                if i + 2 > bytes.len() {
                    return None;
                }
                let seg_len = usize::from(u16::from_be_bytes([bytes[i], bytes[i + 1]]));
                if seg_len < 2 || i.checked_add(seg_len).is_none_or(|end| end > bytes.len()) {
                    return None;
                }
                if marker == 0xdb {
                    if seg_len < 67 {
                        return None;
                    }
                    seen_dqt = true;
                } else if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
                    if seg_len < 8 || dims.is_some() {
                        return None;
                    }
                    let precision = bytes[i + 2];
                    let h = u32::from(u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]));
                    let w = u32::from(u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]));
                    let components = bytes[i + 7];
                    if !matches!(precision, 8 | 12 | 16)
                        || !matches!(components, 1 | 3 | 4)
                        || seg_len != 8 + 3 * usize::from(components)
                    {
                        return None;
                    }
                    for c in 0..usize::from(components) {
                        let sf = bytes[i + 8 + c * 3 + 1];
                        if (sf >> 4) == 0 || (sf & 0x0f) == 0 {
                            return None;
                        }
                    }
                    dims = Some((w, h));
                    sof_components = components;
                    is_dct = !matches!(marker, 0xc3 | 0xc7 | 0xcb | 0xcf);
                } else if marker == 0xda {
                    if dims.is_none() || (is_dct && !seen_dqt) || seg_len < 8 {
                        return None;
                    }
                    let ns = bytes[i + 2];
                    if ns == 0 || ns > sof_components || seg_len != 6 + 2 * usize::from(ns) {
                        return None;
                    }
                    i += seg_len;
                    let mut scan_bytes = 0usize;
                    let mut found_marker = false;
                    while i < bytes.len() {
                        if bytes[i] != 0xff {
                            scan_bytes += 1;
                            i += 1;
                            continue;
                        }
                        let marker_start = i;
                        while i < bytes.len() && bytes[i] == 0xff {
                            i += 1;
                        }
                        if i >= bytes.len() {
                            return None;
                        }
                        let next_marker = bytes[i];
                        if next_marker == 0x00 {
                            scan_bytes += 1;
                            i += 1;
                        } else if (0xd0..=0xd7).contains(&next_marker) {
                            i += 1;
                        } else {
                            i = marker_start;
                            found_marker = true;
                            break;
                        }
                    }
                    if !found_marker || scan_bytes == 0 {
                        return None;
                    }
                    seen_sos = true;
                    continue;
                }
                i += seg_len;
            }
            None
        }
        RasterFormat::Webp => {
            if bytes.len() < 25 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
                return None;
            }
            let riff_size = u32::from_le_bytes(bytes[4..8].try_into().ok()?) as usize;
            if riff_size < 12 || riff_size.checked_add(8) != Some(bytes.len()) {
                return None;
            }
            let chunk_size = u32::from_le_bytes(bytes[16..20].try_into().ok()?) as usize;
            let padded = chunk_size.checked_add(chunk_size & 1)?;
            let chunk_end = 20usize.checked_add(chunk_size)?;
            if 20usize.checked_add(padded).is_none_or(|end| end > bytes.len()) {
                return None;
            }
            match &bytes[12..16] {
                b"VP8 " => {
                    if 20usize.checked_add(padded) != Some(bytes.len()) {
                        return None;
                    }
                    validate_vp8_payload(&bytes[20..chunk_end])
                }
                b"VP8L" => {
                    if 20usize.checked_add(padded) != Some(bytes.len()) {
                        return None;
                    }
                    validate_vp8l_payload(&bytes[20..chunk_end])
                }
                b"VP8X" => {
                    if chunk_size != 10 || bytes.len() <= 30 || (bytes[20] & 0xc1) != 0 || bytes[21..24] != [0, 0, 0] {
                        return None;
                    }
                    let w = (u32::from(bytes[24]) | (u32::from(bytes[25]) << 8) | (u32::from(bytes[26]) << 16)) + 1;
                    let h = (u32::from(bytes[27]) | (u32::from(bytes[28]) << 8) | (u32::from(bytes[29]) << 16)) + 1;
                    let mut offset = 30usize;
                    let mut has_image = false;
                    while offset < bytes.len() {
                        if offset + 8 > bytes.len() {
                            return None;
                        }
                        let fourcc = &bytes[offset..offset + 4];
                        let len = u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().ok()?) as usize;
                        let data_end = offset.checked_add(8)?.checked_add(len)?;
                        let next = offset.checked_add(8)?.checked_add(len.checked_add(len & 1)?)?;
                        if next > bytes.len() {
                            return None;
                        }
                        let payload = &bytes[offset + 8..data_end];
                        match fourcc {
                            b"VP8 " => {
                                validate_vp8_payload(payload)?;
                                has_image = true;
                            }
                            b"VP8L" => {
                                validate_vp8l_payload(payload)?;
                                has_image = true;
                            }
                            b"ANMF" => {
                                if payload.len() < 24 {
                                    return None;
                                }
                                let mut sub = 16usize;
                                let mut frame_ok = false;
                                while sub < payload.len() {
                                    if sub + 8 > payload.len() {
                                        return None;
                                    }
                                    let sub_fourcc = &payload[sub..sub + 4];
                                    let sub_len =
                                        u32::from_le_bytes(payload[sub + 4..sub + 8].try_into().ok()?) as usize;
                                    let sub_end = sub.checked_add(8)?.checked_add(sub_len)?;
                                    let sub_next =
                                        sub.checked_add(8)?.checked_add(sub_len.checked_add(sub_len & 1)?)?;
                                    if sub_next > payload.len() {
                                        return None;
                                    }
                                    if sub_fourcc == b"VP8 " {
                                        validate_vp8_payload(&payload[sub + 8..sub_end])?;
                                        frame_ok = true;
                                    } else if sub_fourcc == b"VP8L" {
                                        validate_vp8l_payload(&payload[sub + 8..sub_end])?;
                                        frame_ok = true;
                                    }
                                    sub = sub_next;
                                }
                                if !frame_ok {
                                    return None;
                                }
                                has_image = true;
                            }
                            _ => {}
                        }
                        offset = next;
                    }
                    has_image.then_some((w, h))
                }
                _ => None,
            }
        }
    }
}

/// Validates a `web-tab.icon-data` / `web-tab-patch.icon-data` raster data URI (API 1.23):
/// `data:image/<png|jpeg|gif|webp>;base64,...`, decoded <= 32 KiB, real raster payload matching
/// its declared MIME type, and dimensions 1..=256 px.
pub fn validate_web_tab_icon_data(data_url: &str, allow_empty: bool) -> Result<(), String> {
    if allow_empty && data_url.is_empty() {
        return Ok(());
    }
    if data_url.is_empty() || data_url.chars().any(char::is_control) {
        return Err("web tab icon-data must be a data:image/<png|jpeg|gif|webp>;base64,... URI".into());
    }
    let (format, payload) = if let Some(p) = data_url.strip_prefix("data:image/png;base64,") {
        (RasterFormat::Png, p)
    } else if let Some(p) = data_url.strip_prefix("data:image/jpeg;base64,") {
        (RasterFormat::Jpeg, p)
    } else if let Some(p) = data_url.strip_prefix("data:image/gif;base64,") {
        (RasterFormat::Gif, p)
    } else if let Some(p) = data_url.strip_prefix("data:image/webp;base64,") {
        (RasterFormat::Webp, p)
    } else {
        return Err("web tab icon-data must be a data:image/<png|jpeg|gif|webp>;base64,... URI".into());
    };
    let decoded = decode_base64_strict(payload, MAX_WEB_TAB_ICON_DATA_BYTES).ok_or_else(|| {
        format!("web tab icon-data must be valid base64 decoding to 1–{MAX_WEB_TAB_ICON_DATA_BYTES} bytes")
    })?;
    let (w, h) = parse_raster_dimensions(format, &decoded).ok_or_else(|| {
        "web tab icon-data does not decode to a valid raster image matching its declared MIME type".to_owned()
    })?;
    if w == 0 || h == 0 || w > MAX_WEB_TAB_ICON_DIM || h > MAX_WEB_TAB_ICON_DIM {
        return Err(format!(
            "web tab icon-data dimensions must be 1×1 to {MAX_WEB_TAB_ICON_DIM}×{MAX_WEB_TAB_ICON_DIM} px (got {w}×{h})"
        ));
    }
    Ok(())
}

/// Validates a `views.open-web-tab` payload (API 1.23).
pub fn validate_web_tab(tab: &crate::WebTab) -> Result<(), String> {
    if tab.tab_id.trim().is_empty() || tab.tab_id.len() > 64 || tab.tab_id.chars().any(char::is_control) {
        return Err("web tab id is 1–64 bytes without control characters".into());
    }
    validate_web_tab_key(&tab.key)?;
    validate_single_line(&tab.title, "title", MAX_WEB_TAB_TITLE, false)?;
    if let Some(icon) = &tab.icon {
        validate_web_tab_icon(icon, false)?;
    }
    if let Some(icon_data) = &tab.icon_data {
        validate_web_tab_icon_data(icon_data, false)?;
    }
    if let Some(params) = &tab.params
        && params.len() > MAX_WEB_TAB_PARAMS
    {
        return Err(format!("web tab params are limited to {MAX_WEB_TAB_PARAMS} bytes"));
    }
    if let Some(tooltip) = &tab.badge_tooltip {
        validate_single_line(tooltip, "badge-tooltip", MAX_WEB_TAB_TOOLTIP, false)?;
    }
    Ok(())
}

/// Validates a `views.update-web-tab` patch (API 1.23).
pub fn validate_web_tab_patch(patch: &crate::WebTabPatch) -> Result<(), String> {
    if let Some(title) = &patch.title {
        validate_single_line(title, "title", MAX_WEB_TAB_TITLE, false)?;
    }
    if let Some(icon) = &patch.icon {
        validate_web_tab_icon(icon, true)?;
    }
    if let Some(icon_data) = &patch.icon_data {
        validate_web_tab_icon_data(icon_data, true)?;
    }
    if let Some(params) = &patch.params
        && params.len() > MAX_WEB_TAB_PARAMS
    {
        return Err(format!("web tab params are limited to {MAX_WEB_TAB_PARAMS} bytes"));
    }
    if let Some(tooltip) = &patch.badge_tooltip {
        validate_single_line(tooltip, "badge-tooltip", MAX_WEB_TAB_TOOLTIP, true)?;
    }
    Ok(())
}

impl From<views::TabBadge> for crate::TabBadge {
    fn from(badge: views::TabBadge) -> Self {
        match badge {
            views::TabBadge::None => Self::None,
            views::TabBadge::Neutral => Self::Neutral,
            views::TabBadge::Accent => Self::Accent,
            views::TabBadge::Warning => Self::Warning,
            views::TabBadge::Danger => Self::Danger,
            views::TabBadge::Success => Self::Success,
        }
    }
}

impl From<views::TabPlacement> for crate::TabPlacement {
    fn from(placement: views::TabPlacement) -> Self {
        match placement {
            views::TabPlacement::Active => Self::Active,
            views::TabPlacement::SplitLeft => Self::SplitLeft,
            views::TabPlacement::SplitRight => Self::SplitRight,
            views::TabPlacement::SplitBottom => Self::SplitBottom,
            views::TabPlacement::BesideLeft => Self::BesideLeft,
            views::TabPlacement::BesideRight => Self::BesideRight,
            views::TabPlacement::BesideBottom => Self::BesideBottom,
        }
    }
}

impl From<views::WebTab> for crate::WebTab {
    fn from(tab: views::WebTab) -> Self {
        Self {
            tab_id: tab.tab_id,
            key: tab.key,
            title: tab.title,
            icon: tab.icon,
            icon_data: tab.icon_data,
            params: tab.params,
            badge: tab.badge.map(Into::into),
            badge_tooltip: tab.badge_tooltip,
            focus: tab.focus,
            placement: tab.placement.into(),
        }
    }
}

impl From<views::WebTabPatch> for crate::WebTabPatch {
    fn from(patch: views::WebTabPatch) -> Self {
        Self {
            title: patch.title,
            icon: patch.icon,
            icon_data: patch.icon_data,
            params: patch.params,
            badge: patch.badge.map(Into::into),
            badge_tooltip: patch.badge_tooltip,
        }
    }
}

impl views::Host for StoreData {
    fn open_terminal_session(&mut self, key: String, title: String, cmd: process::Command) -> Fallible<String> {
        self.open_keyed_terminal(key, title, cmd, None)
    }
    fn open_terminal_session_in(
        &mut self,
        key: String,
        title: String,
        cmd: process::Command,
        cwd: String,
    ) -> Fallible<String> {
        if let Err(e) = self.host.require_api("views.open-terminal-session-in", 18) {
            return Ok(Err(to_wit(e)));
        }
        self.open_keyed_terminal(key, title, cmd, Some(cwd))
    }
    fn write_terminal(&mut self, key: String, text: String) -> Fallible<()> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        if text.len() > MAX_STDIN_BYTES {
            return Ok(Err(wit::Error::Invalid("terminal write too large".into())));
        }
        Ok(self
            .host
            .write_terminal(
                self.invocation.client.as_deref().unwrap(),
                &key,
                text,
                &self.cancel.token(),
                self.remaining(),
            )
            .map_err(to_wit))
    }
    fn open_content_tab(&mut self, tab: views::ContentTab) -> Fallible<()> {
        if let Err(e) = self.require_presentation_window() {
            return Ok(Err(e));
        }
        Ok(self
            .host
            .open_content_tab(
                self.invocation.client.as_deref().unwrap(),
                tab.into(),
                &self.cancel.token(),
                self.remaining(),
            )
            .map_err(to_wit))
    }
    fn open_diff(&mut self, diff: views::ContentDiff, file_name: Option<String>) -> Fallible<()> {
        if let Err(e) = self.require_presentation_window() {
            return Ok(Err(e));
        }
        let diff = crate::FileDiff::from(crate::ContentDiff::from(diff));
        Ok(self.host.open_diff(self.invocation.client.as_deref().unwrap(), diff, file_name).map_err(to_wit))
    }
    fn open_file_diff(&mut self, diff: views::FileDiff, file_name: Option<String>) -> Fallible<()> {
        if let Err(e) = self.require_presentation_window() {
            return Ok(Err(e));
        }
        Ok(self.host.open_diff(self.invocation.client.as_deref().unwrap(), diff.into(), file_name).map_err(to_wit))
    }
    fn open_revision_comparison(&mut self, comparison: views::RevisionComparison) -> Fallible<()> {
        self.request_revision_comparison(comparison)
    }
    fn reply_content_tab(&mut self, request_id: String, reply: views::ContentTabReply) -> Fallible<()> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        Ok(self
            .host
            .reply_content_tab(self.invocation.client.as_deref().unwrap(), &request_id, reply.into())
            .map_err(to_wit))
    }

    fn refresh(&mut self, view: String) -> wasmtime::Result<()> {
        self.host.refresh_view(&clip(view, 64));
        Ok(())
    }

    fn reveal(&mut self, view: String) -> Fallible<()> {
        if let Err(e) = self.require_presentation_window() {
            return Ok(Err(e));
        }
        let client = self.invocation.client.clone();
        Ok(self.host.reveal_view(client.as_deref(), &clip(view, 64), self.interactive).map_err(to_wit))
    }

    fn set_badge(&mut self, view: String, badge: Option<String>) -> Fallible<()> {
        if let Err(e) = self.host.require_api("views.set-badge", 21) {
            return Ok(Err(to_wit(e)));
        }
        let badge = match normalize_view_badge(badge.as_deref()) {
            Ok(badge) => badge,
            Err(msg) => return Ok(Err(wit::Error::Invalid(msg))),
        };
        let client = self.invocation.client.clone();
        Ok(self.host.set_view_badge(client.as_deref(), &view, badge).map_err(to_wit))
    }

    fn post_message(&mut self, view: String, message: String) -> Fallible<()> {
        if message.len() > MAX_VIEW_MESSAGE {
            return Ok(Err(wit::Error::Invalid(format!("messages are limited to {MAX_VIEW_MESSAGE} bytes"))));
        }
        if self.in_mcp_call && self.invocation.client.is_none() {
            return Ok(Err(wit::Error::Invalid("requires an open project window".into())));
        }
        let client = self.invocation.client.clone();
        Ok(self.host.post_view_message(client.as_deref(), &clip(view, 64), message).map_err(to_wit))
    }

    fn open_terminal(&mut self, title: String, program: String, args: Vec<String>) -> Fallible<()> {
        if !self.interactive
            && let Err(e) = self.require_presentation_window()
        {
            return Ok(Err(e));
        }
        if let Err(e) = self.require(Capability::Process(program.clone())) {
            return Ok(Err(e));
        }
        if args.len() > 256 || args.iter().any(|a| a.len() > 4096) {
            return Ok(Err(wit::Error::Invalid("too many or too long arguments".into())));
        }
        let cwd = self.invocation.workspace_root.clone();
        let client = self.invocation.client.clone();
        let title = clip(title, crate::runtime::MAX_TITLE);
        Ok(self.host.open_terminal(client.as_deref(), title, &program, args, cwd.as_deref()).map_err(to_wit))
    }

    fn open_log_tab(&mut self, key: String, title: String, log: views::ProcessLog) -> Fallible<()> {
        if let Err(e) =
            self.require_presentation_window().and_then(|()| self.require(Capability::Process(log.program.clone())))
        {
            return Ok(Err(e));
        }
        if let Err(message) = check_log_tab(&key, &title, &log) {
            return Ok(Err(wit::Error::Invalid(message)));
        }
        let Some(client) = self.invocation.client.clone() else {
            return Ok(Err(wit::Error::Invalid("a log tab opens from a command or event of a window".into())));
        };
        let log = crate::ServiceLog {
            program: log.program,
            args: log.args,
            toggles: log
                .toggles
                .into_iter()
                .map(|t| crate::ServiceLogToggle { id: t.id, label: t.label, args: t.args })
                .collect(),
        };
        Ok(self.host.open_log_tab(&client, key, title, log).map_err(to_wit))
    }

    fn open_location(&mut self, path: String, line: u32, column: u32) -> Fallible<()> {
        if let Ok(real) = sandbox::resolve_granted(&self.builtin_read_roots(), &path) {
            if !self.interactive
                && let Err(e) = self.require_presentation_window()
            {
                return Ok(Err(e));
            }
            return Ok(self.host.open_location(self.client(), &real, line, column).map_err(to_wit));
        }
        if !self.interactive
            && let Err(e) = self.require_presentation_window()
        {
            return Ok(Err(e));
        }
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        let Some(root) = self.invocation.workspace_root.clone() else {
            return Ok(Err(wit::Error::Invalid("no project is open in this window".into())));
        };
        let real = match sandbox::resolve_in_root(&root, &path) {
            Ok(real) => real,
            Err(e) => return Ok(Err(wit::Error::Invalid(e))),
        };
        let client = self.invocation.client.clone();
        Ok(self.host.open_location(client.as_deref(), &real, line, column).map_err(to_wit))
    }

    fn open_web_tab(&mut self, tab: views::WebTab) -> Fallible<()> {
        if let Err(e) = self.host.require_api("views.open-web-tab", 23) {
            return Ok(Err(to_wit(e)));
        }
        if let Err(e) = self.require_presentation_window() {
            return Ok(Err(e));
        }
        let tab: crate::WebTab = tab.into();
        if let Err(msg) = validate_web_tab(&tab) {
            return Ok(Err(wit::Error::Invalid(msg)));
        }
        let client = self.invocation.client.as_deref().unwrap();
        Ok(self.host.open_web_tab(client, tab).map_err(to_wit))
    }

    fn update_web_tab(&mut self, tab_id: String, key: String, patch: views::WebTabPatch) -> Fallible<()> {
        if let Err(e) = self.host.require_api("views.update-web-tab", 23) {
            return Ok(Err(to_wit(e)));
        }
        if self.in_mcp_call && self.invocation.client.is_none() {
            return Ok(Err(wit::Error::Invalid("requires an open project window".into())));
        }
        if let Err(msg) = validate_single_line(&tab_id, "id", 64, false) {
            return Ok(Err(wit::Error::Invalid(msg)));
        }
        if let Err(msg) = validate_web_tab_key(&key) {
            return Ok(Err(wit::Error::Invalid(msg)));
        }
        let patch: crate::WebTabPatch = patch.into();
        if let Err(msg) = validate_web_tab_patch(&patch) {
            return Ok(Err(wit::Error::Invalid(msg)));
        }
        let client = self.invocation.client.clone();
        Ok(self.host.update_web_tab(client.as_deref(), &tab_id, &key, patch).map_err(to_wit))
    }

    fn close_web_tab(&mut self, tab_id: String, key: String) -> Fallible<()> {
        if let Err(e) = self.host.require_api("views.close-web-tab", 23) {
            return Ok(Err(to_wit(e)));
        }
        if let Err(e) = self.require_presentation_window() {
            return Ok(Err(e));
        }
        if let Err(msg) = validate_single_line(&tab_id, "id", 64, false) {
            return Ok(Err(wit::Error::Invalid(msg)));
        }
        if let Err(msg) = validate_web_tab_key(&key) {
            return Ok(Err(wit::Error::Invalid(msg)));
        }
        let client = self.invocation.client.as_deref().unwrap();
        Ok(self.host.close_web_tab(client, &tab_id, &key).map_err(to_wit))
    }

    fn post_tab_message(&mut self, tab_id: String, key: String, message: String) -> Fallible<()> {
        if let Err(e) = self.host.require_api("views.post-tab-message", 23) {
            return Ok(Err(to_wit(e)));
        }
        if message.len() > MAX_VIEW_MESSAGE {
            return Ok(Err(wit::Error::Invalid(format!("messages are limited to {MAX_VIEW_MESSAGE} bytes"))));
        }
        if self.in_mcp_call && self.invocation.client.is_none() {
            return Ok(Err(wit::Error::Invalid("requires an open project window".into())));
        }
        if let Err(msg) = validate_single_line(&tab_id, "id", 64, false) {
            return Ok(Err(wit::Error::Invalid(msg)));
        }
        if let Err(msg) = validate_web_tab_key(&key) {
            return Ok(Err(wit::Error::Invalid(msg)));
        }
        let client = self.invocation.client.clone();
        Ok(self.host.post_tab_message(client.as_deref(), &tab_id, &key, message).map_err(to_wit))
    }
}

impl settings::Host for StoreData {
    fn get(&mut self, key: String) -> wasmtime::Result<Option<String>> {
        let root = if self.invocation.global_settings { None } else { self.invocation.workspace_root.clone() };
        Ok(self.host.setting(root.as_deref(), &clip(key, 128)))
    }

    fn open(&mut self, page: Option<String>) -> Fallible<()> {
        self.open_settings(SettingsTarget::Page(page.map(|p| clip(p, 128))))
    }

    fn open_permissions(&mut self) -> Fallible<()> {
        self.open_settings(SettingsTarget::Permissions)
    }
}

impl StoreData {
    fn open_settings(&mut self, target: SettingsTarget) -> Fallible<()> {
        if let Err(e) = self.require_interactive() {
            return Ok(Err(e));
        }
        let client = self.invocation.client.clone();
        Ok(self.host.open_settings(client.as_deref(), target).map_err(to_wit))
    }
}

impl views_bindings::openidea::plugin::view_types::Host for StoreData {}

fn file_kind(t: std::fs::FileType) -> workspace::FileKind {
    if t.is_file() {
        workspace::FileKind::File
    } else if t.is_dir() {
        workspace::FileKind::Directory
    } else if t.is_symlink() {
        workspace::FileKind::Symlink
    } else {
        workspace::FileKind::Other
    }
}

/// `project.stat` and `fs.stat`: the metadata of `real`, named `shown` in errors.
fn file_stat(real: &Path, shown: &str) -> Result<workspace::FileStat, wit::Error> {
    let meta = std::fs::symlink_metadata(real).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => wit::Error::NotFound(format!("{shown}: no such file")),
        _ => wit::Error::Failed(e.to_string()),
    })?;
    let modified = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs());
    Ok(workspace::FileStat { kind: file_kind(meta.file_type()), size: meta.len(), modified })
}

/// A refused `fs` call as the plugin sees it: `denied` carries the capability
/// string, so the plugin can say exactly what its manifest lacks.
impl From<sandbox::Refusal> for wit::Error {
    fn from(refusal: sandbox::Refusal) -> Self {
        match refusal {
            sandbox::Refusal::Denied(cap) => Self::Denied(cap),
            sandbox::Refusal::Invalid(message) => Self::Invalid(message),
            sandbox::Refusal::NotFound(message) => Self::NotFound(message),
        }
    }
}

/// Files outside the open projects, gated by `fs.read:<path>` and
/// `fs.write:<path>` grants.
impl fs::Host for StoreData {
    fn plugin_dir(&mut self) -> Fallible<String> {
        Ok(self.host.plugin_dir().map(|dir| to_ipc(&dir)).map_err(to_wit))
    }

    fn read_file(&mut self, path: String) -> Fallible<String> {
        let real = match self.granted_file(&path) {
            Ok(real) => real,
            Err(e) => return Ok(Err(e)),
        };
        Ok(self.host.read_text_file(&real, sandbox::MAX_READ_BYTES as usize).map_err(to_wit))
    }

    fn read_bytes(&mut self, path: String) -> Fallible<Vec<u8>> {
        use std::io::Read;
        let real = match self.granted_file(&path) {
            Ok(real) => real,
            Err(e) => return Ok(Err(e)),
        };
        let max = sandbox::MAX_READ_BYTES;
        let read = std::fs::File::open(&real).and_then(|file| {
            let mut bytes = Vec::new();
            // One byte over: a file that grew past the limit is refused, not truncated.
            file.take(max + 1).read_to_end(&mut bytes).map(|_| bytes)
        });
        Ok(match read {
            Ok(bytes) if bytes.len() as u64 > max => {
                Err(wit::Error::Invalid(format!("{path}: larger than {} MiB", max >> 20)))
            }
            Ok(bytes) => Ok(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                Err(wit::Error::NotFound(format!("{path}: no such file")))
            }
            Err(e) => Err(wit::Error::Failed(format!("{path}: {e}"))),
        })
    }

    fn stat(&mut self, path: String) -> Fallible<workspace::FileStat> {
        Ok(self.granted_file(&path).and_then(|real| file_stat(&real, &path)))
    }

    fn read_range(&mut self, path: String, offset: u64, max: u32) -> Fallible<fs::ByteRange> {
        use std::io::{Error, ErrorKind, Read, Seek, SeekFrom};

        let real = match self.granted_file(&path) {
            Ok(real) => real,
            Err(e) => return Ok(Err(e)),
        };
        let read = std::fs::metadata(&real).and_then(|meta| {
            if !meta.is_file() {
                return Err(Error::new(ErrorKind::InvalidInput, "not a file"));
            }
            let mut file = std::fs::File::open(real)?;
            let size = file.metadata()?.len();
            let offset = offset.min(size);
            let len = u64::from(max).min(sandbox::MAX_READ_BYTES).min(size - offset);
            file.seek(SeekFrom::Start(offset))?;
            let mut data = Vec::with_capacity(len as usize);
            file.take(len).read_to_end(&mut data)?;
            Ok(fs::ByteRange { offset, data, size })
        });
        Ok(read.map_err(|e| match e.kind() {
            ErrorKind::InvalidInput => wit::Error::Invalid(format!("{path}: {e}")),
            ErrorKind::NotFound => wit::Error::NotFound(format!("{path}: no such file")),
            _ => wit::Error::Failed(format!("{path}: {e}")),
        }))
    }

    fn read_dir(&mut self, path: String) -> Fallible<Vec<fs::DirEntry>> {
        let real = match self.granted_file(&path) {
            Ok(real) => real,
            Err(e) => return Ok(Err(e)),
        };
        let read = match std::fs::read_dir(&real) {
            Ok(read) => read,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Err(wit::Error::NotFound(format!("{path}: no such directory"))));
            }
            Err(_) if real.is_file() => return Ok(Err(wit::Error::Invalid(format!("{path}: not a directory")))),
            Err(e) => return Ok(Err(wit::Error::Failed(format!("{path}: {e}")))),
        };
        let mut entries: Vec<fs::DirEntry> = read
            .flatten()
            .take(sandbox::MAX_LIST_ENTRIES)
            .map(|e| fs::DirEntry {
                name: e.file_name().to_string_lossy().into_owned(),
                kind: e.file_type().map_or(workspace::FileKind::Other, file_kind),
            })
            .collect();
        // Sorted, so what a plugin picks doesn't depend on the disk's order.
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(Ok(entries))
    }

    fn write_file(&mut self, path: String, text: String) -> Fallible<()> {
        if text.len() > sandbox::MAX_WRITE_BYTES {
            return Ok(Err(too_much_to_write(&path)));
        }
        Ok(self.writable_file(&path).and_then(|real| self.host.write_text_file(&real, &text).map_err(to_wit)))
    }

    fn write_bytes(&mut self, path: String, bytes: Vec<u8>) -> Fallible<()> {
        if bytes.len() > sandbox::MAX_WRITE_BYTES {
            return Ok(Err(too_much_to_write(&path)));
        }
        Ok(self.writable_file(&path).and_then(|real| self.host.write_bytes_file(&real, &bytes).map_err(to_wit)))
    }
}

/// The limits of a log tab, the same a web view's `open-log-tab` has.
fn check_log_tab(key: &str, title: &str, log: &views::ProcessLog) -> Result<(), String> {
    let line = |s: &str, max: usize| !s.is_empty() && s.chars().count() <= max && !s.contains(['\0', '\r', '\n']);
    let args = |a: &[String]| a.iter().all(|a| a.len() <= 4096 && !a.contains('\0'));
    let total = log.args.len() + log.toggles.iter().map(|t| t.args.len()).sum::<usize>();
    let mut ids = std::collections::BTreeSet::new();
    if !line(key, 128) || !line(title, 256) {
        Err("a log tab's key (at most 128 characters) and title (256) are one nonempty line".into())
    } else if !line(&log.program, 256) || log.program.trim() != log.program {
        Err(format!("{:?} is not a program name", log.program))
    } else if log.toggles.len() > 32
        || log.toggles.iter().any(|t| !line(&t.id, 64) || !line(&t.label, 128) || !ids.insert(t.id.as_str()))
    {
        Err("at most 32 toggles, with unique ids (at most 64 characters) and labels (128)".into())
    } else if total > 256 || !args(&log.args) || log.toggles.iter().any(|t| !args(&t.args)) {
        Err("at most 256 arguments in all, of at most 4096 bytes each".into())
    } else {
        Ok(())
    }
}

fn too_much_to_write(path: &str) -> wit::Error {
    wit::Error::Invalid(format!("{path}: more than {} MiB to write", sandbox::MAX_WRITE_BYTES >> 20))
}

/// Largest message between a plugin and its view's frame.
const MAX_VIEW_MESSAGE: usize = 8 << 20;

pub(crate) mod indexing_bindings {
    wasmtime::component::bindgen!({
        world: "indexing", path: "../../wit",
        with: { "openidea:plugin/types": super::bindings::openidea::plugin::types },
    });
}

/// The optional `detail-provider` export.
pub(crate) mod details_bindings {
    wasmtime::component::bindgen!({
        world: "details", path: "../../wit",
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/workspace": super::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": super::bindings::openidea::plugin::editor,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
        },
    });
}

/// The optional `commit-checker` export.
pub(crate) mod commit_checks_bindings {
    wasmtime::component::bindgen!({
        world: "commit-checks", path: "../../wit",
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/workspace": super::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": super::bindings::openidea::plugin::editor,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
            "openidea:plugin/commit": super::bindings::openidea::plugin::commit,
        },
    });
}

pub(crate) mod semantic_bindings {
    wasmtime::component::bindgen!({
        world: "semantic-tokens", path: "../../wit",
        with: { "openidea:plugin/types": super::bindings::openidea::plugin::types },
    });
}

pub(crate) mod hover_bindings {
    wasmtime::component::bindgen!({
        world: "hover", path: "../../wit",
        with: { "openidea:plugin/types": super::bindings::openidea::plugin::types },
    });
}

pub(crate) mod inlay_bindings {
    wasmtime::component::bindgen!({
        world: "inlay-hints", path: "../../wit",
        with: { "openidea:plugin/types": super::bindings::openidea::plugin::types },
    });
}

pub(crate) mod syntax_decoration_bindings {
    wasmtime::component::bindgen!({
        world: "syntax-decorations", path: "../../wit",
        with: { "openidea:plugin/types": super::bindings::openidea::plugin::types },
    });
}

pub(crate) mod endpoints_bindings {
    wasmtime::component::bindgen!({
        world: "endpoints", path: "../../wit",
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/workspace": super::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": super::bindings::openidea::plugin::editor,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
        },
    });
}

pub(crate) mod search_bindings {
    wasmtime::component::bindgen!({
        world: "search", path: "../../wit",
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/workspace": super::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": super::bindings::openidea::plugin::editor,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
        },
    });
}

pub(crate) mod project_view_bindings {
    wasmtime::component::bindgen!({
        world: "project-view-exports", path: "../../wit",
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/workspace": super::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": super::bindings::openidea::plugin::editor,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
            "openidea:plugin/project-view-types": super::bindings::openidea::plugin::project_view_types,
        },
    });
}

impl bindings::openidea::plugin::project_view_types::Host for StoreData {}

impl bindings::openidea::plugin::project_view::Host for StoreData {
    fn refresh(&mut self, view_id: String, directory: Option<String>) -> Fallible<()> {
        if let Err(error) = self.require(Capability::ProjectRead).and_then(|_| self.require_interactive()) {
            return Ok(Err(error));
        }
        Ok(self
            .host
            .refresh_project_view(self.client(), self.invocation.workspace_root.as_deref(), &view_id, directory)
            .map_err(to_wit))
    }

    fn select_in(&mut self, view_id: String, path: String, focus: Option<bool>) -> Fallible<()> {
        if let Err(error) = self.require(Capability::ProjectRead).and_then(|_| self.require_window()) {
            return Ok(Err(error));
        }
        Ok(self
            .host
            .select_in_project_view(self.client().expect("checked"), &view_id, path, focus.unwrap_or(true))
            .map_err(to_wit))
    }
}

/// The optional `file-actions` export.
pub(crate) mod file_actions_bindings {
    wasmtime::component::bindgen!({
        world: "file-actions-provider", path: "../../wit",
        with: { "openidea:plugin/types": super::bindings::openidea::plugin::types },
    });
}

/// Paths belong to the UI machine, which can have a different OS than the plugin host.
fn validate_ui_path(path: &str) -> Result<(), wit::Error> {
    let b = path.as_bytes();
    let absolute = path.starts_with('/')
        || path.starts_with("\\\\")
        || (b.first().is_some_and(u8::is_ascii_alphabetic)
            && b.get(1) == Some(&b':')
            && matches!(b.get(2), Some(b'/' | b'\\')));
    if !absolute || path.len() > 8192 || path.chars().any(char::is_control) {
        return Err(wit::Error::Invalid("expected an absolute UI directory path of at most 8192 bytes".into()));
    }
    Ok(())
}

impl From<bindings::openidea::plugin::views::ContentAction> for crate::ContentAction {
    fn from(v: bindings::openidea::plugin::views::ContentAction) -> Self {
        Self { id: v.id, label: v.label, icon: v.icon, primary: v.primary, save: v.save }
    }
}

impl From<bindings::openidea::plugin::views::ContentTab> for crate::ContentTab {
    fn from(v: bindings::openidea::plugin::views::ContentTab) -> Self {
        Self {
            key: v.key,
            title: v.title,
            file_name: v.file_name,
            language: v.language,
            content: v.content,
            read_only: v.read_only,
            actions: v.actions.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<bindings::openidea::plugin::views::ContentDiff> for crate::ContentDiff {
    fn from(v: bindings::openidea::plugin::views::ContentDiff) -> Self {
        Self { left: v.left, right: v.right, left_label: v.left_label, right_label: v.right_label, title: v.title }
    }
}

impl From<bindings::openidea::plugin::views::FileDiff> for crate::FileDiff {
    fn from(v: bindings::openidea::plugin::views::FileDiff) -> Self {
        Self { left: v.left, right: v.right, left_label: v.left_label, right_label: v.right_label, title: v.title }
    }
}

impl From<bindings::openidea::plugin::views::ContentTabReply> for crate::ContentTabReply {
    fn from(v: bindings::openidea::plugin::views::ContentTabReply) -> Self {
        Self {
            content: v.content,
            saved: v.saved,
            read_only: v.read_only,
            status: v.status,
            error: v.error,
            diff: v.diff.map(Into::into),
        }
    }
}

impl StoreData {
    fn register_plugin_run_target(
        &mut self,
        project: Resource<ProjectRes>,
        target: crate::PluginRunTarget,
    ) -> Fallible<()> {
        if let Err(e) = self.require(Capability::Process(target.program.clone())) {
            return Ok(Err(e));
        }
        let res = self.table.get(&project)?;
        let root = res.root.clone();
        // Components built for API 1.18 or later have a registration from an outdated
        // handle refused; older ones keep registering whatever the generation.
        let generation = self.host.require_api("project.generation", 18).is_ok().then_some(res.generation);
        Ok(self.host.register_run_target(&root, target, generation).map_err(to_wit))
    }
}

impl bindings::openidea::plugin::run_targets::Host for StoreData {
    fn register(
        &mut self,
        project: Resource<ProjectRes>,
        target: bindings::openidea::plugin::run_targets::RunTarget,
    ) -> Fallible<()> {
        self.register_plugin_run_target(
            project,
            crate::PluginRunTarget {
                id: target.id,
                name: target.name,
                program: target.program,
                args: target.args,
                workdir_args: target.workdir_args,
                container_root: target.container_root,
                commands: target
                    .commands
                    .into_iter()
                    .map(|(name, args)| ide_core::remote_settings::PluginCommandOverride {
                        name,
                        args,
                        workdir_args: None,
                    })
                    .collect(),
            },
        )
    }
    fn register_with_overrides(
        &mut self,
        project: Resource<ProjectRes>,
        target: bindings::openidea::plugin::run_targets::RunTargetWithOverrides,
    ) -> Fallible<()> {
        self.register_plugin_run_target(
            project,
            crate::PluginRunTarget {
                id: target.id,
                name: target.name,
                program: target.program,
                args: target.args,
                workdir_args: target.workdir_args,
                container_root: target.container_root,
                commands: target
                    .commands
                    .into_iter()
                    .map(|c| ide_core::remote_settings::PluginCommandOverride {
                        name: c.name,
                        args: c.args,
                        workdir_args: c.workdir_args,
                    })
                    .collect(),
            },
        )
    }
    fn unregister(&mut self, project: Resource<ProjectRes>, id: String) -> wasmtime::Result<()> {
        let root = self.table.get(&project)?.root.clone();
        self.host.unregister_run_target(&root, &id);
        Ok(())
    }
}

impl bindings::openidea::plugin::run::Host for StoreData {
    fn start(&mut self, config: String, args: Vec<String>, debug: bool) -> Fallible<String> {
        self.start_with_options(
            config,
            args,
            bindings::openidea::plugin::run::StartOptions { debug, output_mode: None },
        )
    }

    fn start_with_options(
        &mut self,
        config: String,
        args: Vec<String>,
        options: bindings::openidea::plugin::run::StartOptions,
    ) -> Fallible<String> {
        use bindings::openidea::plugin::run::OutputMode as WitOutputMode;
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        if args.len() > MAX_ARGS || args.iter().any(|a| a.len() > MAX_ARG_BYTES || a.contains('\0')) {
            return Ok(Err(wit::Error::Invalid("invalid run arguments".into())));
        }
        let options = crate::PluginRunStartOptions {
            debug: options.debug,
            output_mode: options.output_mode.map(|m| match m {
                WitOutputMode::Pipes => crate::PluginOutputMode::Pipes,
                WitOutputMode::Pty => crate::PluginOutputMode::Pty,
            }),
        };
        Ok(self
            .host
            .start_run(
                self.invocation.client.as_deref().unwrap(),
                &config,
                args,
                options,
                &self.cancel.token(),
                self.remaining(),
            )
            .map_err(to_wit))
    }

    fn stop(&mut self, id: String) -> Fallible<()> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        if id.trim().is_empty() || id.len() > MAX_TITLE || id.contains('\0') {
            return Ok(Err(wit::Error::Invalid("invalid run id".into())));
        }
        Ok(self
            .host
            .stop_run(self.invocation.client.as_deref().unwrap(), &id, &self.cancel.token(), self.remaining())
            .map_err(to_wit))
    }

    fn upsert_configuration(&mut self, draft: bindings::openidea::plugin::run::RunConfigDraft) -> Fallible<String> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        if draft.name.trim().is_empty() || draft.name.len() > MAX_TITLE || draft.name.contains('\0') {
            return Ok(Err(wit::Error::Invalid("invalid configuration name".into())));
        }
        if draft.type_id.trim().is_empty() || draft.type_id.len() > MAX_TITLE || draft.type_id.contains('\0') {
            return Ok(Err(wit::Error::Invalid("invalid run configuration type id".into())));
        }
        if draft.args.len() > MAX_ARGS || draft.args.iter().any(|a| a.len() > MAX_ARG_BYTES || a.contains('\0')) {
            return Ok(Err(wit::Error::Invalid("invalid run arguments".into())));
        }
        if draft.env.len() > 64
            || draft.env.iter().any(|(k, v)| k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0'))
        {
            return Ok(Err(wit::Error::Invalid("invalid environment variable".into())));
        }
        if draft.params.len() > 128
            || draft.params.iter().any(|(k, v)| k.trim().is_empty() || k.contains('\0') || v.contains('\0'))
        {
            return Ok(Err(wit::Error::Invalid("invalid configuration parameter".into())));
        }
        let draft = crate::RunConfigDraft {
            id: draft.id,
            type_id: draft.type_id,
            name: draft.name,
            command: draft.command,
            args: draft.args,
            cwd: draft.cwd,
            env: draft.env,
            params: draft.params,
            allow_parallel: draft.allow_parallel,
        };
        Ok(self
            .host
            .upsert_run_configuration(
                self.invocation.client.as_deref().unwrap(),
                draft,
                &self.cancel.token(),
                self.remaining(),
            )
            .map_err(to_wit))
    }

    fn open_edit_configurations(&mut self, config_id: Option<String>) -> Fallible<()> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        if let Some(ref id) = config_id
            && (id.trim().is_empty() || id.len() > MAX_TITLE || id.contains('\0'))
        {
            return Ok(Err(wit::Error::Invalid("invalid configuration id".into())));
        }
        Ok(self
            .host
            .open_edit_configurations(
                self.invocation.client.as_deref().unwrap(),
                config_id,
                &self.cancel.token(),
                self.remaining(),
            )
            .map_err(to_wit))
    }
}
pub(crate) mod run_configurations_bindings {
    wasmtime::component::bindgen!({ world: "configurations-provider", path: "../../wit" });
}
pub(crate) mod launch_configurations_bindings {
    wasmtime::component::bindgen!({ world: "launch-configurations-provider", path: "../../wit",
        with: { "openidea:plugin/types": super::bindings::openidea::plugin::types },
    });
}
pub(crate) mod execution_configurations_bindings {
    wasmtime::component::bindgen!({ world: "execution-configurations-provider", path: "../../wit",
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/run": super::bindings::openidea::plugin::run,
        },
    });
}
pub(crate) mod test_results_bindings {
    wasmtime::component::bindgen!({ world: "test-results-provider", path: "../../wit",
        with: { "openidea:plugin/types": super::bindings::openidea::plugin::types },
    });
}

#[cfg(test)]
mod project_ui_tests {
    use super::{body_contains_secret_placeholder, validate_ui_path};
    #[test]
    fn validates_ui_paths_without_using_the_plugin_hosts_os() {
        for path in ["/work/repo", "C:/work/repo", r"C:\work\repo", r"\\server\share\repo"] {
            assert!(validate_ui_path(path).is_ok(), "{path:?}");
        }
        for path in ["repo", "C:repo", "/bad\npath", ""] {
            assert!(validate_ui_path(path).is_err(), "{path:?}");
        }
        assert!(validate_ui_path(&format!("/{}", "x".repeat(8192))).is_err());
    }

    #[test]
    fn detects_secret_placeholders_in_request_bodies() {
        assert!(!body_contains_secret_placeholder(None));
        assert!(!body_contains_secret_placeholder(Some(b"grant_type=client_credentials")));
        assert!(body_contains_secret_placeholder(Some(b"refresh_token={{secret:slack_refresh_token}}")));
        assert!(!body_contains_secret_placeholder(Some(b"\xFF{{secret:refresh_token}}")));
    }
}

pub(crate) mod diagnostics_bindings {
    wasmtime::component::bindgen!({
        world: "editor-diagnostics", path: "../../wit",
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/diagnostics": super::bindings::openidea::plugin::diagnostics,
        },
    });
}

pub(crate) fn diagnostics_from_wit(items: Vec<diagnostics::Diagnostic>, source: &str) -> Vec<ide_core::Diagnostic> {
    items
        .into_iter()
        .take(MAX_DIAGNOSTICS)
        .map(|d| ide_core::Diagnostic {
            range: ide_core::Range::new(pos(d.range.start), pos(d.range.end)),
            severity: match d.severity {
                diagnostics::Severity::Error => ide_core::Severity::Error,
                diagnostics::Severity::Warning => ide_core::Severity::Warning,
                diagnostics::Severity::Info => ide_core::Severity::Info,
                diagnostics::Severity::Hint => ide_core::Severity::Hint,
            },
            message: clip(d.message, 4096),
            source: Some(d.source.map_or_else(|| source.to_owned(), |s| clip(s, 128))),
            code: d.code.map(|c| clip(c, 128)),
            unnecessary: d.tags.iter().any(|t| t == "unnecessary"),
            deprecated: d.tags.iter().any(|t| t == "deprecated"),
            server: Some(source.to_owned()),
        })
        .collect()
}

/// An IPC connection owned by this plugin instance.
pub struct ConnectionRes {
    id: u64,
    host: std::sync::Arc<dyn crate::HostApi>,
}
impl Drop for ConnectionRes {
    fn drop(&mut self) {
        self.host.ipc_close(self.id);
    }
}
impl ipc::Host for StoreData {
    fn connect(&mut self, name: String) -> Fallible<Resource<ConnectionRes>> {
        if let Err(e) = ide_extension::validate_ipc_name(&name, false) {
            return Ok(Err(wit::Error::Invalid(e)));
        }
        if let Err(e) = self.require(Capability::Ipc(name.clone())) {
            return Ok(Err(e));
        }
        let name = match ide_extension::expand_ipc_name(&name) {
            Ok(name) => name,
            Err(e) => return Ok(Err(wit::Error::Invalid(e))),
        };
        // Like `process.run` and `net.fetch`, an IPC operation stops before the call's deadline so
        // a stalled peer comes back to the guest as an error instead of trapping the instance.
        match self.host.ipc_connect(&name, &self.cancel.token(), self.io_timeout()) {
            Ok(id) => self.push(ConnectionRes { id, host: self.host.clone() }).map(Ok),
            Err(e) => {
                self.grant_io_error_grace();
                Ok(Err(to_wit(e)))
            }
        }
    }
}
impl ipc::HostConnection for StoreData {
    fn write(&mut self, this: Resource<ConnectionRes>, bytes: Vec<u8>) -> Fallible<()> {
        if bytes.len() > 1 << 20 {
            return Ok(Err(wit::Error::Invalid("at most 1 MiB per write".into())));
        }
        let id = self.table.get(&this)?.id;
        let result = self.host.ipc_write(id, bytes, &self.cancel.token(), self.io_timeout());
        if result.is_err() {
            self.grant_io_error_grace();
        }
        Ok(result.map_err(to_wit))
    }
    fn read(&mut self, this: Resource<ConnectionRes>, max_bytes: u32, timeout_ms: u32) -> Fallible<Vec<u8>> {
        let id = self.table.get(&this)?.id;
        let budget = self.io_timeout();
        let wanted = Duration::from_millis(u64::from(timeout_ms));
        let result =
            self.host.ipc_read(id, (max_bytes as usize).min(1 << 20), wanted.min(budget), &self.cancel.token());
        // Nothing arrived before the call's budget ran out: the guest still gets its empty read.
        if result.as_ref().map_or(true, |bytes| bytes.is_empty() && wanted >= budget) {
            self.grant_io_error_grace();
        }
        Ok(result.map_err(to_wit))
    }
    fn close(&mut self, this: Resource<ConnectionRes>) -> Fallible<()> {
        let id = self.table.get(&this)?.id;
        self.host.ipc_close(id);
        Ok(Ok(()))
    }
    fn drop(&mut self, this: Resource<ConnectionRes>) -> wasmtime::Result<()> {
        self.table.delete(this)?;
        Ok(())
    }
}

impl bindings::openidea::plugin::command_runner::Host for StoreData {
    fn execute(&mut self, id: String, arg: Option<String>) -> Fallible<Option<String>> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        if !self.host.owns_command(&id)
            && let Err(e) = self.require(Capability::IdeCommands)
        {
            return Ok(Err(e));
        }
        if id.len() > 256 || arg.as_ref().is_some_and(|a| a.len() > 64 << 10) {
            return Ok(Err(wit::Error::Invalid("command id or argument too long".into())));
        }
        Ok(self
            .host
            .execute_command(&self.invocation, &id, arg, &self.cancel.token(), self.remaining())
            .map_err(to_wit))
    }
}

/// A desktop OAuth listener; its URI remains available after the one-shot wait.
pub struct LoopbackRes {
    id: u64,
    uri: String,
    host: std::sync::Arc<dyn crate::HostApi>,
}
impl Drop for LoopbackRes {
    fn drop(&mut self) {
        self.host.close_loopback(self.id);
    }
}
/// Validates a loopback port for `auth.begin-loopback-port` (API 1.23): `0` (ephemeral) or `1024..=65535`.
pub fn validate_loopback_port(port: u16) -> Result<(), String> {
    if port != 0 && port < 1024 {
        return Err("loopback port must be 0 or 1024..=65535".into());
    }
    Ok(())
}

impl bindings::openidea::plugin::auth::Host for StoreData {
    fn begin_loopback(&mut self, path: String) -> Fallible<Resource<LoopbackRes>> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        match self.host.begin_loopback(self.invocation.client.as_deref().expect("checked"), &path) {
            Ok((id, uri)) => self.push(LoopbackRes { id, uri, host: self.host.clone() }).map(Ok),
            Err(e) => Ok(Err(to_wit(e))),
        }
    }
    fn begin_loopback_port(&mut self, path: String, port: u16) -> Fallible<Resource<LoopbackRes>> {
        if let Err(e) = self.host.require_api("auth.begin-loopback-port", 23) {
            return Ok(Err(to_wit(e)));
        }
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        if let Err(msg) = validate_loopback_port(port) {
            return Ok(Err(wit::Error::Invalid(msg)));
        }
        match self.host.begin_loopback_port(self.invocation.client.as_deref().expect("checked"), &path, port) {
            Ok((id, uri)) => self.push(LoopbackRes { id, uri, host: self.host.clone() }).map(Ok),
            Err(e) => Ok(Err(to_wit(e))),
        }
    }
}
impl bindings::openidea::plugin::auth::HostLoopback for StoreData {
    fn redirect_uri(&mut self, this: Resource<LoopbackRes>) -> wasmtime::Result<String> {
        Ok(self.table.get(&this)?.uri.clone())
    }
    fn wait(&mut self, this: Resource<LoopbackRes>, timeout_ms: u32) -> Fallible<Option<String>> {
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        let id = self.table.get(&this)?.id;
        let client = self.invocation.client.as_deref().expect("checked");
        let started = Instant::now();
        let result =
            self.host.wait_loopback(client, id, Duration::from_millis(u64::from(timeout_ms)), &self.cancel.token());
        let waited = started.elapsed();
        self.deadline += waited;
        self.call_started += waited;
        Ok(result.map_err(to_wit))
    }
    fn drop(&mut self, this: Resource<LoopbackRes>) -> wasmtime::Result<()> {
        self.table.delete(this)?;
        Ok(())
    }
}

impl bindings::openidea::plugin::output::Host for StoreData {
    fn append(&mut self, channel: String, text: String) -> Fallible<()> {
        Ok(self.host.output_write(&channel, Some(&text)).map_err(to_wit))
    }
    fn clear(&mut self, channel: String) -> Fallible<()> {
        Ok(self.host.output_write(&channel, None).map_err(to_wit))
    }
    fn reveal(&mut self, channel: String) -> Fallible<()> {
        if let Err(e) = self.require_presentation_window() {
            return Ok(Err(e));
        }
        Ok(self.host.output_reveal(self.invocation.client.as_deref().expect("checked"), &channel).map_err(to_wit))
    }
}

fn diagnostic_to_wit(d: ide_core::Diagnostic) -> diagnostics::Diagnostic {
    diagnostics::Diagnostic {
        range: range_to_wit(&d.range),
        severity: match d.severity {
            ide_core::Severity::Error => diagnostics::Severity::Error,
            ide_core::Severity::Warning => diagnostics::Severity::Warning,
            ide_core::Severity::Info => diagnostics::Severity::Info,
            ide_core::Severity::Hint => diagnostics::Severity::Hint,
        },
        message: d.message,
        code: d.code,
        source: d.source,
        tags: [(d.unnecessary, "unnecessary"), (d.deprecated, "deprecated")]
            .into_iter()
            .filter(|(yes, _)| *yes)
            .map(|(_, tag)| tag.into())
            .collect(),
        related: Vec::new(),
    }
}
impl StoreData {
    /// Shared by `set` and `set-markdown`: both replace the same set-id namespace.
    fn replace_decorations(&mut self, path: String, set_id: String, items: Vec<crate::Decoration>) -> Fallible<()> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        if items.len() > 10_000 {
            return Ok(Err(wit::Error::Invalid("at most 10000 decorations per file".into())));
        }
        let real = match self.decoration_path(&path) {
            Ok(real) => real,
            Err(e) => return Ok(Err(e)),
        };
        Ok(self.host.decorations(Some(&real), &set_id, items).map_err(to_wit))
    }
}

impl bindings::openidea::plugin::decorations::Host for StoreData {
    fn set(
        &mut self,
        path: String,
        set_id: String,
        items: Vec<bindings::openidea::plugin::decorations::Decoration>,
    ) -> Fallible<()> {
        let items = items
            .into_iter()
            .map(|d| crate::Decoration {
                range: core_range(d.range),
                style: d.style,
                hover: d.hover,
                after: d.after,
                markdown_hover: None,
                colors: None,
                actions: vec![],
            })
            .collect();
        self.replace_decorations(path, set_id, items)
    }
    fn set_markdown(
        &mut self,
        path: String,
        set_id: String,
        items: Vec<bindings::openidea::plugin::decorations::MarkdownDecoration>,
    ) -> Fallible<()> {
        let items = items
            .into_iter()
            .map(|d| crate::Decoration {
                range: core_range(d.range),
                style: d.style,
                hover: d.hover,
                after: d.after,
                markdown_hover: d.markdown_hover,
                colors: None,
                actions: vec![],
            })
            .collect();
        self.replace_decorations(path, set_id, items)
    }
    fn set_styled(
        &mut self,
        path: String,
        set_id: String,
        items: Vec<bindings::openidea::plugin::decorations::StyledDecoration>,
    ) -> Fallible<()> {
        let items = items
            .into_iter()
            .map(|d| crate::Decoration {
                range: core_range(d.range),
                style: d.style,
                hover: d.hover,
                after: d.after,
                markdown_hover: d.markdown_hover,
                colors: d
                    .colors
                    .map(|c| crate::DecorationColors { foreground: c.foreground, background: c.background }),
                actions: vec![],
            })
            .collect();
        self.replace_decorations(path, set_id, items)
    }
    fn set_actionable(
        &mut self,
        path: String,
        set_id: String,
        items: Vec<bindings::openidea::plugin::decorations::ActionableDecoration>,
    ) -> Fallible<()> {
        if let Err(e) = self.host.require_api("decorations.set-actionable", 21) {
            return Ok(Err(to_wit(e)));
        }
        let items = items
            .into_iter()
            .map(|d| crate::Decoration {
                range: core_range(d.range),
                style: d.style,
                hover: d.hover,
                after: d.after,
                markdown_hover: d.markdown_hover,
                colors: d
                    .colors
                    .map(|c| crate::DecorationColors { foreground: c.foreground, background: c.background }),
                actions: d
                    .actions
                    .into_iter()
                    .map(|a| crate::CardAction {
                        icon: a.icon,
                        label: a.label,
                        tooltip: a.tooltip,
                        command: a.command,
                        argument: a.argument,
                    })
                    .collect(),
            })
            .collect();
        self.replace_decorations(path, set_id, items)
    }
    fn clear(&mut self, set_id: String) -> Fallible<()> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        Ok(self.host.decorations(None, &set_id, Vec::new()).map_err(to_wit))
    }
    fn set_file(
        &mut self,
        path: String,
        set_id: String,
        item: bindings::openidea::plugin::decorations::FileDecoration,
    ) -> Fallible<()> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        let real = match self.decoration_path(&path) {
            Ok(real) => real,
            Err(e) => return Ok(Err(e)),
        };
        Ok(self
            .host
            .file_decorations(
                Some(&real),
                &set_id,
                Some(crate::FileDecoration {
                    badge: item.badge,
                    style: item.style,
                    tooltip: item.tooltip,
                    note: None,
                    icon: None,
                }),
            )
            .map_err(to_wit))
    }
    fn clear_file(&mut self, set_id: String) -> Fallible<()> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        Ok(self.host.file_decorations(None, &set_id, None).map_err(to_wit))
    }
    fn set_file_note(&mut self, path: String, set_id: String, note: String, tooltip: Option<String>) -> Fallible<()> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        let real = match self.decoration_path(&path) {
            Ok(real) => real,
            Err(e) => return Ok(Err(e)),
        };
        let item = crate::FileDecoration { badge: None, style: String::new(), tooltip, note: Some(note), icon: None };
        Ok(self.host.file_decorations(Some(&real), &set_id, Some(item)).map_err(to_wit))
    }
    fn set_file_icon(&mut self, path: String, set_id: String, icon: String, tooltip: Option<String>) -> Fallible<()> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        let real = match self.decoration_path(&path) {
            Ok(real) => real,
            Err(e) => return Ok(Err(e)),
        };
        let item = crate::FileDecoration { badge: None, style: String::new(), tooltip, note: None, icon: Some(icon) };
        Ok(self.host.file_decorations(Some(&real), &set_id, Some(item)).map_err(to_wit))
    }
    fn set_file_icons(&mut self, set_id: String, items: Vec<(String, String)>) -> Fallible<()> {
        if let Err(e) = self.require(Capability::ProjectRead) {
            return Ok(Err(e));
        }
        if items.len() > 10_000 {
            return Ok(Err(wit::Error::Invalid("at most 10000 file icons per set".into())));
        }
        let mut resolved = Vec::with_capacity(items.len());
        for (path, icon) in items {
            match self.decoration_path(&path) {
                Ok(real) => resolved.push((real, icon)),
                Err(e) => return Ok(Err(e)),
            }
        }
        Ok(self.host.file_icon_decorations(&set_id, resolved).map_err(to_wit))
    }
}

pub(crate) mod language_features_bindings {
    wasmtime::component::bindgen!({ world: "editor-language-features", path: "../../wit",
        with: { "openidea:plugin/types": super::bindings::openidea::plugin::types },
    });
}
pub(crate) mod injections_bindings {
    wasmtime::component::bindgen!({ world: "language-injections", path: "../../wit",
        with: { "openidea:plugin/types": super::bindings::openidea::plugin::types },
    });
}

impl bindings::openidea::plugin::database::Host for StoreData {
    fn describe_table(
        &mut self,
        project: Resource<ProjectRes>,
        table: bindings::openidea::plugin::database::TableRef,
    ) -> Fallible<bindings::openidea::plugin::database::TableSchema> {
        if let Err(e) = self.require(Capability::DatabaseSchema) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let table = crate::PluginDatabaseTableRef {
            source_id: table.source_id,
            catalog: table.catalog,
            schema: table.schema,
            table: table.table,
        };
        let result =
            self.host.database_table_schema(&root, self.client(), &table, &self.cancel.token(), self.io_timeout());
        if result.is_err() {
            self.grant_io_error_grace();
        }
        use bindings::openidea::plugin::database as db;
        Ok(result
            .map(|s| db::TableSchema {
                comment: s.comment,
                columns: s
                    .columns
                    .into_iter()
                    .map(|c| db::ColumnSchema {
                        name: c.name,
                        data_type: c.data_type,
                        nullable: c.nullable,
                        default_value: c.default_value,
                        primary_key: c.primary_key,
                        comment: c.comment,
                    })
                    .collect(),
                indexes: s
                    .indexes
                    .into_iter()
                    .map(|i| db::IndexSchema { name: i.name, unique: i.unique, columns: i.columns })
                    .collect(),
                foreign_keys: s
                    .foreign_keys
                    .into_iter()
                    .map(|f| db::ForeignKeySchema {
                        columns: f.columns,
                        referenced_schema: f.referenced_schema,
                        referenced_table: f.referenced_table,
                        referenced_columns: f.referenced_columns,
                    })
                    .collect(),
            })
            .map_err(to_wit))
    }
    fn connected_sources(
        &mut self,
        project: Resource<ProjectRes>,
    ) -> Fallible<Vec<bindings::openidea::plugin::database::ConnectedSource>> {
        if let Err(e) = self.require(Capability::DatabaseSchema) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let result = self.host.database_connected_sources(&root, self.client());
        if result.is_err() {
            self.grant_io_error_grace();
        }
        use bindings::openidea::plugin::database as db;
        Ok(result
            .map(|sources| {
                sources
                    .into_iter()
                    .map(|s| db::ConnectedSource {
                        source_id: s.source_id,
                        name: s.name,
                        driver: s.driver,
                        database: s.database,
                    })
                    .collect()
            })
            .map_err(to_wit))
    }
    fn list_schemas(&mut self, project: Resource<ProjectRes>, source_id: String) -> Fallible<Vec<String>> {
        if let Err(e) = self.require(Capability::DatabaseSchema) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let result =
            self.host.database_list_schemas(&root, self.client(), &source_id, &self.cancel.token(), self.io_timeout());
        if result.is_err() {
            self.grant_io_error_grace();
        }
        Ok(result.map_err(to_wit))
    }
    fn list_tables(
        &mut self,
        project: Resource<ProjectRes>,
        source_id: String,
        schema: String,
    ) -> Fallible<Vec<bindings::openidea::plugin::database::TableSummary>> {
        if let Err(e) = self.require(Capability::DatabaseSchema) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let result = self.host.database_list_tables(
            &root,
            self.client(),
            &source_id,
            &schema,
            &self.cancel.token(),
            self.io_timeout(),
        );
        if result.is_err() {
            self.grant_io_error_grace();
        }
        use bindings::openidea::plugin::database as db;
        Ok(result
            .map(|tables| {
                tables
                    .into_iter()
                    .map(|t| db::TableSummary { name: t.name, kind: t.kind, comment: t.comment })
                    .collect()
            })
            .map_err(to_wit))
    }
    fn execute_query(
        &mut self,
        project: Resource<ProjectRes>,
        source_id: String,
        sql: String,
        max_rows: Option<u32>,
    ) -> Fallible<bindings::openidea::plugin::database::QueryResult> {
        if let Err(e) = self.require(Capability::DatabaseQuery) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let result = self.host.database_execute_query(
            &root,
            self.client(),
            &source_id,
            &sql,
            max_rows,
            &self.cancel.token(),
            self.io_timeout(),
        );
        if result.is_err() {
            self.grant_io_error_grace();
        }
        use bindings::openidea::plugin::database as db;
        Ok(result
            .map(|r| db::QueryResult {
                columns: r
                    .columns
                    .into_iter()
                    .map(|c| db::QueryColumn { name: c.name, type_name: c.type_name })
                    .collect(),
                rows: r.rows,
                affected: r.affected,
                has_more: r.has_more,
                elapsed_ms: r.elapsed_ms,
            })
            .map_err(to_wit))
    }
    fn open_console(
        &mut self,
        project: Resource<ProjectRes>,
        source_id: String,
        sql: Option<String>,
        schema: Option<String>,
    ) -> Fallible<()> {
        if let Err(e) = self.require(Capability::DatabaseSchema) {
            return Ok(Err(e));
        }
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let client = self.invocation.client.clone().unwrap_or_default();
        Ok(self
            .host
            .database_open_console(&root, &client, &source_id, sql.as_deref(), schema.as_deref())
            .map_err(to_wit))
    }
    fn open_table_data(
        &mut self,
        project: Resource<ProjectRes>,
        table: bindings::openidea::plugin::database::TableRef,
    ) -> Fallible<()> {
        if let Err(e) = self.require(Capability::DatabaseQuery) {
            return Ok(Err(e));
        }
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let client = self.invocation.client.clone().unwrap_or_default();
        let table = crate::PluginDatabaseTableRef {
            source_id: table.source_id,
            catalog: table.catalog,
            schema: table.schema,
            table: table.table,
        };
        Ok(self.host.database_open_table_data(&root, &client, &table).map_err(to_wit))
    }
    fn upsert_source(
        &mut self,
        project: Resource<ProjectRes>,
        source: bindings::openidea::plugin::database::DataSource,
    ) -> Fallible<()> {
        if let Err(e) = self.require(Capability::DatabaseSources) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        Ok(self
            .host
            .database_upsert(
                &root,
                crate::PluginDataSource {
                    id: source.id,
                    name: source.name,
                    driver: source.driver,
                    host: source.host,
                    port: source.port,
                    database: source.database,
                    user: source.user,
                    url: source.url,
                    options: source.options,
                },
            )
            .map_err(to_wit))
    }
    fn remove_source(&mut self, project: Resource<ProjectRes>, id: String) -> Fallible<()> {
        if let Err(e) = self.require(Capability::DatabaseSources) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        Ok(self.host.database_remove(&root, &id).map_err(to_wit))
    }
    fn sources(&mut self, project: Resource<ProjectRes>) -> Fallible<Vec<String>> {
        if let Err(e) = self.require(Capability::DatabaseSources) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        Ok(self.host.database_sources(&root).map_err(to_wit))
    }
    fn set_credential(&mut self, project: Resource<ProjectRes>, id: String, password: String) -> Fallible<()> {
        if let Err(e) = self.require(Capability::DatabaseSources) {
            return Ok(Err(e));
        }
        if password.len() > 64 << 10 {
            return Ok(Err(wit::Error::Invalid("credential exceeds 64 KiB".into())));
        }
        let root = self.table.get(&project)?.root.clone();
        Ok(self.host.database_credential(&root, &id, password).map_err(to_wit))
    }
    fn connect(&mut self, project: Resource<ProjectRes>, id: String) -> Fallible<()> {
        if let Err(e) = self.require(Capability::DatabaseSources).and_then(|_| self.require_window()) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let started = Instant::now();
        let result = self.host.database_connect(
            &root,
            self.client().unwrap(),
            &id,
            &self.cancel.token(),
            Duration::from_secs(180),
        );
        let waited = started.elapsed();
        self.deadline += waited;
        self.call_started += waited;
        Ok(result.map_err(to_wit))
    }
}
/// The longest method name and params a plugin may send a language server.
const MAX_LSP_METHOD: usize = 256;
const MAX_LSP_PARAMS: usize = 1 << 20;

impl StoreData {
    fn lsp_call(
        &mut self,
        project: Resource<ProjectRes>,
        server: String,
        method: String,
        params: Option<String>,
        notify: bool,
    ) -> Fallible<String> {
        if let Err(e) = self.require(Capability::Lsp(server.clone())) {
            return Ok(Err(e));
        }
        if method.len() > MAX_LSP_METHOD || params.as_ref().is_some_and(|p| p.len() > MAX_LSP_PARAMS) {
            return Ok(Err(wit::Error::Invalid("method exceeds 256 bytes or params exceed 1 MiB".into())));
        }
        let root = self.table.get(&project)?.root.clone();
        let token = self.cancel.token();
        let timeout = self.io_timeout();
        let outcome = self.host.lsp_request(&root, &server, &method, params, notify, &token, timeout);
        if outcome.is_err() {
            self.grant_io_error_grace();
        }
        Ok(outcome.map_err(to_wit))
    }
}

impl bindings::openidea::plugin::language_servers::Host for StoreData {
    fn request(
        &mut self,
        project: Resource<ProjectRes>,
        server: String,
        method: String,
        params: Option<String>,
    ) -> Fallible<String> {
        self.lsp_call(project, server, method, params, false)
    }
    fn notify(
        &mut self,
        project: Resource<ProjectRes>,
        server: String,
        method: String,
        params: Option<String>,
    ) -> Fallible<()> {
        Ok(self.lsp_call(project, server, method, params, true)?.map(|_| ()))
    }
    fn definition(
        &mut self,
        project: Resource<ProjectRes>,
        path: String,
        at: wit::Position,
    ) -> Fallible<Vec<wit::Location>> {
        if let Err(e) = self.require(Capability::CodeSemantics) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let at = ide_core::Pos { line: at.line, col: at.character };
        let result = self.host.lsp_definition(&root, &path, at, &self.cancel.token(), self.io_timeout());
        if result.is_err() {
            self.grant_io_error_grace();
        }
        Ok(result
            .map(|locs| {
                locs.into_iter()
                    .map(|l| wit::Location { path: to_ipc(&l.path), range: range_to_wit(&l.range) })
                    .collect()
            })
            .map_err(to_wit))
    }
    fn type_definition(
        &mut self,
        project: Resource<ProjectRes>,
        path: String,
        at: wit::Position,
    ) -> Fallible<Vec<wit::Location>> {
        if let Err(e) = self.require(Capability::CodeSemantics) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let at = ide_core::Pos { line: at.line, col: at.character };
        let result = self.host.lsp_type_definition(&root, &path, at, &self.cancel.token(), self.io_timeout());
        if result.is_err() {
            self.grant_io_error_grace();
        }
        Ok(result
            .map(|locs| {
                locs.into_iter()
                    .map(|l| wit::Location { path: to_ipc(&l.path), range: range_to_wit(&l.range) })
                    .collect()
            })
            .map_err(to_wit))
    }
    fn implementations(
        &mut self,
        project: Resource<ProjectRes>,
        path: String,
        at: wit::Position,
    ) -> Fallible<Vec<wit::Location>> {
        if let Err(e) = self.require(Capability::CodeSemantics) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let at = ide_core::Pos { line: at.line, col: at.character };
        let result = self.host.lsp_implementations(&root, &path, at, &self.cancel.token(), self.io_timeout());
        if result.is_err() {
            self.grant_io_error_grace();
        }
        Ok(result
            .map(|locs| {
                locs.into_iter()
                    .map(|l| wit::Location { path: to_ipc(&l.path), range: range_to_wit(&l.range) })
                    .collect()
            })
            .map_err(to_wit))
    }
    fn references(
        &mut self,
        project: Resource<ProjectRes>,
        path: String,
        at: wit::Position,
        limit: u32,
    ) -> Fallible<Vec<wit::Location>> {
        if let Err(e) = self.require(Capability::CodeSemantics) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let at = ide_core::Pos { line: at.line, col: at.character };
        let result = self.host.lsp_references(
            &root,
            &path,
            at,
            limit.min(500) as usize,
            &self.cancel.token(),
            self.io_timeout(),
        );
        if result.is_err() {
            self.grant_io_error_grace();
        }
        Ok(result
            .map(|locs| {
                locs.into_iter()
                    .map(|l| wit::Location { path: to_ipc(&l.path), range: range_to_wit(&l.range) })
                    .collect()
            })
            .map_err(to_wit))
    }
    fn hover_info(
        &mut self,
        project: Resource<ProjectRes>,
        path: String,
        at: wit::Position,
    ) -> Fallible<Option<String>> {
        if let Err(e) = self.require(Capability::CodeSemantics) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let at = ide_core::Pos { line: at.line, col: at.character };
        let result = self.host.lsp_hover_info(&root, &path, at, &self.cancel.token(), self.io_timeout());
        if result.is_err() {
            self.grant_io_error_grace();
        }
        Ok(result.map_err(to_wit))
    }
    fn document_symbols(
        &mut self,
        project: Resource<ProjectRes>,
        path: String,
    ) -> Fallible<Vec<workspace::SymbolInfo>> {
        if let Err(e) = self.require(Capability::CodeSemantics) {
            return Ok(Err(e));
        }
        let root = self.table.get(&project)?.root.clone();
        let result = self.host.lsp_document_symbols(&root, &path, &self.cancel.token(), self.io_timeout());
        if result.is_err() {
            self.grant_io_error_grace();
        }
        Ok(result
            .map(|symbols| {
                symbols
                    .into_iter()
                    .map(|s| workspace::SymbolInfo {
                        name: s.name,
                        kind: s.kind,
                        container: s.container,
                        location: wit::Location {
                            path: to_ipc(&s.location.path),
                            range: range_to_wit(&s.location.range),
                        },
                    })
                    .collect()
            })
            .map_err(to_wit))
    }
}

impl bindings::openidea::plugin::extensions::Host for StoreData {
    fn contributions(&mut self, point: String) -> Fallible<Vec<bindings::openidea::plugin::extensions::Contribution>> {
        Ok(self
            .host
            .extension_contributions(&clip(point, 128))
            .map(|list| {
                list.into_iter()
                    .map(|(plugin, data)| bindings::openidea::plugin::extensions::Contribution { plugin, data })
                    .collect()
            })
            .map_err(to_wit))
    }
}
impl bindings::openidea::plugin::mcp::Host for StoreData {
    fn stdio_command(&mut self) -> wasmtime::Result<Option<Vec<String>>> {
        Ok(self.client().and_then(|client| self.host.mcp_stdio_command(client)))
    }
}

impl bindings::openidea::plugin::agents::Host for StoreData {
    fn fork_session(&mut self, agent: String, session_id: String, cwd: String) -> Fallible<String> {
        if let Err(e) = self.require(Capability::Agents) {
            return Ok(Err(e));
        }
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        let client = self.invocation.client.clone().unwrap_or_default();
        Ok(self.host.fork_agent_session(&client, &agent, &session_id, Path::new(&cwd)).map_err(to_wit))
    }
    fn start_task(&mut self, task: bindings::openidea::plugin::agents::NewTask) -> Fallible<String> {
        if let Err(e) = self.host.require_api("agents.start-task", 21) {
            return Ok(Err(to_wit(e)));
        }
        if let Err(e) = self.require(Capability::Agents) {
            return Ok(Err(e));
        }
        if let Err(e) = self.require_window() {
            return Ok(Err(e));
        }
        let client = self.invocation.client.clone().unwrap_or_default();
        let fork = task.fork.as_ref().map(|f| (f.session_id.as_str(), Path::new(&f.cwd)));
        Ok(self.host.start_agent_task(&client, &task.provider, &task.prompt, fork).map_err(to_wit))
    }
}

pub(crate) mod mcp_bindings {
    wasmtime::component::bindgen!({ world: "mcp-tools", path: "../../wit",
        with: {
            "openidea:plugin/types": super::bindings::openidea::plugin::types,
            "openidea:plugin/invocation": super::bindings::openidea::plugin::invocation,
        },
    });
}

/// Optional API 1.5 run-target launch validation.
/// The optional `run-anything-provider` export (API 1.18), bound on its own when present.
pub(crate) mod run_anything_bindings {
    wasmtime::component::bindgen!({ world: "run-anything-exports", path: "../../wit" });
}

/// The optional `run-configuration-completion` export (API 1.18), bound on its own when present.
pub(crate) mod run_config_completion_bindings {
    wasmtime::component::bindgen!({ world: "run-configuration-completion-exports", path: "../../wit" });
}

pub(crate) mod run_target_validation_bindings {
    wasmtime::component::bindgen!({ world: "run-target-validator", path: "../../wit" });
}
