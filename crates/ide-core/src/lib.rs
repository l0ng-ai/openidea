//! Shared vocabulary for every OpenIDEA crate.
//!
//! Anything that crosses a crate boundary or the IPC boundary lives here, so
//! feature crates depend on `ide-core` and never on each other's internals.
//! All IPC-facing types derive `specta::Type`, which generates `src/bindings.ts`.

pub mod ai_policy;
pub mod build_jobs;
pub mod canonical;
pub mod cli_process;
pub mod cmake_file_api;
pub mod container;
pub mod editor_settings;
pub mod elevated;
pub mod error;
pub mod event;
pub mod go;
pub mod gradle;
pub mod gradle_daemon;
pub mod html_encoding;
pub mod ids;
pub mod ignored;
pub mod input;
pub mod inspection_settings;
pub mod ipc_bytes;
pub mod ipc_path;
pub mod jar_manifest;
pub mod java_runtime;
pub mod jsonc;
pub mod maven_config;
pub mod memory;
pub mod network_path;
pub mod output_encoding;
pub mod output_rate;
pub mod platform;
pub mod private_temp;
pub mod process;
pub mod project_dir;
pub mod project_env;
pub mod project_roots;
pub mod proxy_settings;
pub mod pty;
pub mod real_path;
pub mod remote_settings;
pub mod replace;
pub mod settings;
pub mod subtrees;
pub mod task;
pub mod text;
pub mod tool_path;
pub mod updates;
pub mod utf8;
pub mod version_managers;
pub mod web_server_settings;
pub mod workflow_settings;
pub mod wsl;
pub mod xml_encoding;

pub use canonical::canonicalize;
pub use error::{IdeError, IdeResult};
pub use event::{EventSink, IdeEvent, NullSink, SharedSink};
pub use ids::*;
pub use ipc_bytes::IpcBytes;
pub use ipc_path::IpcPath;
pub use subtrees::Subtrees;
pub use text::*;
pub use tokio_util::sync::CancellationToken;
