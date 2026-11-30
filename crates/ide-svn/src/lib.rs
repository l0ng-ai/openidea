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
    MIN_VERSION, Prompt, PromptHandler, Settings, SvnContext, detect as detected_executable, is_login_required,
    with_credentials,
};
pub use ops::{Depth, ResolveAccept};
pub use workspace::{Layout, Repository, WorkingCopy};
pub use xml::{Lock, StatusEntry};
