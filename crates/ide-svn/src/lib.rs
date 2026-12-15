//! Subversion integration on the installed `svn` CLI.
//!
//! [`WorkingCopy`] is a working copy found on disk. It implements
//! [`ide_vcs::Backend`] (the Changes view, diff viewer, annotate and log) and
//! adds what only Subversion has: update, cleanup, resolve, locks,
//! changelists, `svn:ignore`, switch, merge, checkout and relocate.

mod backend;
mod cli;
mod ops;
mod shelf;
mod unversioned;
mod workspace;
mod xml;

pub use cli::{
    BranchConfig, MIN_VERSION, Prompt, PromptHandler, Settings, SvnContext, detect as detected_executable,
    is_login_required, quietly, with_credentials,
};
pub use ops::{
    BranchCompareEntry, BranchEntry, BranchLayout, CleanupOptions, Depth, EligibleRevision, EligibleRevisionsPage,
    IncomingChange, IncomingPath, IncomingRevision, MergeOptions, MergeResult, PropertyDiff, RemoteEntry,
    ResolveAccept, UpdateOptions, UpdateResult, WorkingCopyInfo, cat_url, export_url, list_url, remote_copy,
    remote_delete, remote_log, remote_mkdir, repository_root_url,
};
pub use workspace::{Layout, Repository, WorkingCopy};
pub use xml::{Lock, StatusEntry};

/// Whether svn can be given `text` (a file name, a list name) as an argument: on Windows, in the
/// system's ANSI code page only (see [`cli::native_encoding`]).
pub fn svn_can_name(text: &str) -> bool {
    cli::native_bytes(text).is_ok()
}

use ide_core::IdeResult;
use std::path::Path;
use std::sync::Arc;

/// Finds the Subversion working copies of one project for the host: every
/// working copy it finds runs svn with the project's [`SvnContext`].
pub struct Provider {
    ctx: Arc<SvnContext>,
}

impl Provider {
    pub fn new(ctx: Arc<SvnContext>) -> Self {
        Self { ctx }
    }
}

impl ide_vcs::BackendProvider for Provider {
    fn discover(&self, folder: &Path) -> IdeResult<Option<Arc<dyn ide_vcs::Backend>>> {
        Ok(WorkingCopy::discover(folder, self.ctx.clone())?.map(|wc| Arc::new(wc) as Arc<dyn ide_vcs::Backend>))
    }

    /// Every checkout root and every directory external holds `.svn` (svn 1.7+).
    fn marker(&self) -> Option<&str> {
        Some(".svn")
    }
}
