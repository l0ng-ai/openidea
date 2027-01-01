//! The WebAssembly runtime for plugins (wasmtime, component model, WASI
//! preview 2). Package handling, extension points and grants live in
//! `ide-extension`; the host that assembles them is `ide-host::plugins`.
//!
//! Each plugin with code runs in its own wasmtime `Store`: no files, env or
//! network beyond what [`HostApi`] grants, a fuel budget and wall-clock
//! deadline per call, and a linear-memory cap. A trap (panic, budget
//! exhausted, permission violation, cancellation) poisons the instance; the
//! host drops it. Each active plugin's runtime lives on its own [`Actor`] thread.

mod actor;
pub mod indexing;
mod limiter;
mod plugin_stderr;
mod runtime;
mod sandbox;
pub mod search;
mod types;
mod wit_host;
mod write_session;

pub use actor::{Actor, ActorError, Pending};
pub use runtime::review;
pub use runtime::{
    API_VERSION, ApiCall, CANCELLED, CallCancel, CallError, GuestError, HostApi, MAX_CLIPBOARD_BYTES, PluginEngine,
    Runtime, RuntimeSetup, SettingsTarget, SoftBudgetLogThrottle, TimeoutDiagnostics, check_api, component_api,
    host_api,
};
pub use sandbox::{
    MAX_READ_BYTES, Refusal, inside_root, inside_roots, read_text, resolve_granted, resolve_in_root, resolve_in_roots,
    resolve_new_in_root, resolve_new_in_roots, resolve_real, resolve_writable, resolve_writable_in_root,
    resolve_writable_in_roots,
};
pub use types::*;
pub use wasmtime::component::Component;
pub use wit_host::visibility_bindings::exports::openidea::plugin::mcp_tool_visibility::ToolVisibility;
pub use wit_host::{
    is_web_tab_svg_path, normalize_view_badge, validate_loopback_port, validate_web_tab, validate_web_tab_icon_data,
    validate_web_tab_key, validate_web_tab_patch,
};

mod execution;
pub use execution::*;

mod syntax_decorations;
pub use syntax_decorations::{
    MAX_SYNTAX_MARKS, MAX_SYNTAX_NAME, MAX_SYNTAX_NODES, MAX_SYNTAX_RANGES, SYNTAX_TOKENS, SyntaxSnapshotError,
    filter_syntax_marks, syntax_foreground, syntax_token_allowed, validate_syntax_snapshot,
};

pub use ide_core::remote_settings::PluginRunTarget;

pub mod language_features;
