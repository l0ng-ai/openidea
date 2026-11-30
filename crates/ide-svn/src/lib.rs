//! Subversion integration on the installed `svn` CLI.
//!
//! [`WorkingCopy`] is a working copy found on disk. It implements
//! [`ide_vcs::Backend`] (the Changes view, diff viewer, annotate and log) and
//! adds what only Subversion has: update, cleanup, resolve, locks,
//! changelists, `svn:ignore`, switch, merge, checkout and relocate.

mod backend;
mod cli;
mod ops;
mod workspace;
mod xml;

pub use cli::{
    MIN_VERSION, Prompt, PromptHandler, Settings, detect as detected_executable, is_login_required, set_prompt_handler,
    set_settings, settings, with_credentials,
};
pub use ops::{Depth, ResolveAccept};
pub use workspace::{Repository, WorkingCopy};
pub use xml::{Lock, StatusEntry};

use ide_core::IdeResult;

/// Major and minor version of the configured executable (`svn --version --quiet`).
pub fn version() -> IdeResult<(u32, u32)> {
    cli::version_of(&cli::executable()?)
}
