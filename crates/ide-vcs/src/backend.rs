//! The version-control backend abstraction (#743).
//!
//! `ide-vcs` grew up Git-only: [`Repo`] talks to git through gitoxide and the
//! `git` CLI. A second backend (Perforce first, maybe SVN later) must serve the
//! same UI — the Commit / Local Changes tool window, the diff viewer, the log
//! and Annotate — without that UI learning backend specifics.
//!
//! [`Backend`] is that surface: status of the working area, the text and mode
//! of a file at a revision, unified diffs, line hunks and annotate, the change
//! log, and the writes a user makes from the Changes view — stage ("open for
//! edit/add" in Perforce), discard ("revert") and commit ("submit").
//!
//! Deliberately Git-only concepts stay on [`Repo`]: branches and remotes,
//! stash, rebase/merge/cherry-pick, tags, worktrees, the index's staged /
//! unstaged split beyond what [`FileStatus`] already carries, and Restricted
//! Mode. A caller that needs them downcasts through [`Backend::as_git`]; a
//! caller that must work for every backend uses only the trait. As Perforce
//! support lands, methods that turn out to be needed generically move here.
//!
//! Git repositories stay where they are (`ide-host`'s `Repos`). Every other
//! backend comes from a [`BackendProvider`] registered with the host, which
//! finds its working copies in a trusted project; the host then routes the
//! Changes view, status, log and the IDE's file operations to them. A
//! backend's own commands (changelists, locks…) reach its concrete type by
//! upcasting to `&dyn Any` and downcasting.

use crate::{
    BackendChangelist, BlameLine, BlockHistory, Branch, ChangedFile, Commit, CommitOptions, ConflictDetail,
    ConflictSide, FileStatus, LineHunk, LogDetails, LogQuery, MergeVersions, PendingChange, Repo, RevisionChange,
    TextEncoding, VcsKind,
};
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::any::Any;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// What an update of a working copy changed ([`Backend::update`]): IntelliJ's Update Info.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UpdateSummary {
    /// Files and folders added, deleted, changed or merged.
    pub changed: usize,
    /// Each file or folder the update touched, with its action.
    pub items: Vec<UpdatedItem>,
    /// The working copy's revision before and after the update.
    pub from_revision: Option<String>,
    pub to_revision: Option<String>,
    /// Externals the same update fetched, each at its own repository's revision.
    pub externals: Vec<ExternalUpdate>,
}

/// The files of an external an update fetched (`svn:externals`): another repository, so its
/// revisions are not the working copy's.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ExternalUpdate {
    pub root: PathBuf,
    pub items: Vec<UpdatedItem>,
    /// The revision the external reached; the one it was at is not printed.
    pub to_revision: Option<String>,
}

/// One file or folder of an [`UpdateSummary`]: `action` is svn's four status columns as it
/// prints them (`U   `, ` U  `, `C   `, `   C`), or `restored` / `skipped`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UpdatedItem {
    pub path: PathBuf,
    pub action: String,
    /// Its path in the repository (`/trunk/src/a.txt`), when known: a deleted file is read there.
    pub repo_path: Option<String>,
    /// The revision it was at before the update, when that is not the working copy's: an
    /// update of a file whose BASE differs from its folder's (a mixed-revision working copy).
    pub from_revision: Option<String>,
}

/// Finds the working copies of one non-Git version control system. Registered
/// once at host startup; the host asks it about the project root and each
/// content root of a trusted project only, because answering may run the
/// system's client (a `P4CONFIG` can name a program as its server).
pub trait BackendProvider: Send + Sync {
    /// The working copy holding `folder` (at it or above it), `None` when
    /// there is none. An unreachable server or a missing client is `Ok(None)`
    /// or an error the host logs; either way the folder gets no backend.
    fn discover(&self, folder: &Path) -> IdeResult<Option<Arc<dyn Backend>>>;

    /// A file or folder a working copy's root holds (Subversion's `.svn`, also in each
    /// directory external). The host looks for it below the project root and content roots,
    /// as it looks for nested `.git`, asks [`discover`](Self::discover) about each folder
    /// holding it, and rescans when one appears. `None` (Perforce, which has no marker): only
    /// the project root and content roots are asked.
    fn marker(&self) -> Option<&str> {
        None
    }
}

/// The version-control surface the Changes view, diff viewer, annotate and log
/// need from a repository. Implemented by every supported backend; today that
/// is Git via [`Repo`].
///
/// Revision strings follow the backend's own syntax: git revisions (`HEAD`,
/// `:0` for the index, ids, `<id>^`…) for the Git backend; a Perforce backend
/// takes `#have`, `@label` or a change number, and its "index" side is the
/// opened-file state.
pub trait Backend: Send + Sync + Any {
    /// The repository's working root.
    fn root(&self) -> &Path;

    /// The version control system this is.
    fn kind(&self) -> VcsKind;

    /// What the branch widget shows where Git shows the current branch: a
    /// Perforce stream or client, Subversion's `trunk` or `branches/x`.
    /// `None` shows nothing; Git's own branch comes from `Repo::branch_info`.
    fn head_label(&self) -> Option<String> {
        None
    }

    /// Working-area changes, in the same shape `git status` gives: staged and
    /// unstaged kinds per path. A backend without an index reports everything
    /// as `unstaged`.
    fn status(&self) -> IdeResult<Vec<FileStatus>>;

    /// Working-area changes for `paths` only (absolute; those outside the root
    /// are ignored), which is what a watcher batch needs. The default is the
    /// full status: always correct, just not proportional to the batch.
    fn status_paths(&self, paths: &[PathBuf]) -> IdeResult<Vec<FileStatus>> {
        let _ = paths;
        self.status()
    }

    /// What is versioned below `folder`, for a backend where a commit leaves a folder's files
    /// with nothing in [`status`](Self::status) to name them.
    fn versioned_files(&self, _folder: &Path) -> IdeResult<Vec<PathBuf>> {
        Ok(Vec::new())
    }

    /// The files behind the deleted entries `paths`: a folder's files, a file itself, each with
    /// whether it is only gone from disk (`true`) rather than scheduled for deletion. For a
    /// backend whose [`status`](Self::status) reports a deleted folder alone; Git lists the
    /// files themselves.
    fn deleted_files(&self, paths: &[PathBuf]) -> IdeResult<Vec<(PathBuf, bool)>> {
        Ok(paths.iter().map(|path| (path.clone(), false)).collect())
    }

    /// Raw bytes of `path` at `rev` (the encoding detection of a file that
    /// is not on disk reads them); `None` when absent there.
    fn file_bytes_at(&self, path: &Path, rev: Option<&str>) -> IdeResult<Option<Vec<u8>>>;

    /// The size of `path` at `rev` without reading it, for a bounded read; `None` when unknown.
    fn file_size_at(&self, _path: &Path, _rev: Option<&str>) -> IdeResult<Option<u64>> {
        Ok(None)
    }

    /// Text of `path` at `rev`; `None` when absent there.
    fn file_at(&self, path: &Path, rev: Option<&str>, encoding: TextEncoding) -> IdeResult<Option<String>>;

    /// The file's mode at `rev` in the backend's own notation (git's `100644`,
    /// `100755`, `120000`…; a Perforce backend reports the filetype, where
    /// `+x` is the executable case). `None` when absent there. The diff viewer
    /// shows "File mode changed" when the texts compare equal but the modes
    /// differ. `rev` follows [`file_at`](Self::file_at)'s rules, `WT` reads the
    /// worktree.
    fn file_mode_at(&self, path: &Path, rev: Option<&str>) -> IdeResult<Option<String>>;

    /// Unified diff text of `path`'s working change (against the depot/HEAD
    /// side), empty when unchanged.
    fn diff_text(&self, path: &Path, staged: bool, encoding: TextEncoding) -> IdeResult<String>;

    /// Working tree against `against` (or the base revision) as a patch,
    /// optionally restricted to a file.
    fn working_tree_patch(
        &self,
        path: Option<&Path>,
        against: Option<&str>,
        max_bytes: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<String>;

    /// Gutter markers: `current_text`'s hunks against the base.
    fn line_hunks(
        &self,
        path: &Path,
        current_text: &str,
        against_index: bool,
        encoding: TextEncoding,
    ) -> IdeResult<Vec<LineHunk>>;

    /// Annotate: who last changed each line of `path` (`text` when given is the
    /// buffer, not the disk file).
    fn blame(
        &self,
        path: &Path,
        text: Option<&str>,
        revision: Option<&str>,
        encoding: TextEncoding,
    ) -> IdeResult<Vec<BlameLine>>;

    /// History for Selection: the changes that touched `lines` (0-based) of
    /// `text` (the buffer, or the disk file when `None`).
    fn block_history(
        &self,
        path: &Path,
        text: Option<&str>,
        lines: (u32, u32),
        encoding: TextEncoding,
        cancel: &CancellationToken,
    ) -> IdeResult<BlockHistory>;

    /// The change log, newest first.
    fn log(&self, query: &LogQuery, cancel: &CancellationToken) -> IdeResult<Vec<Commit>>;

    /// The full description of a change in the log (its message, and for Git
    /// the containing branches and signature).
    fn log_details(&self, revision: &str) -> IdeResult<LogDetails>;

    /// Files `commit` changed.
    fn commit_files(&self, commit: &str) -> IdeResult<Vec<ChangedFile>>;

    /// What `commit` did to the one file `path`; `None` when it left the file as it was. Backends
    /// that can read one file's change without listing the whole commit override this.
    fn commit_file_change(&self, commit: &str, path: &str) -> IdeResult<Option<ChangedFile>> {
        Ok(self.commit_files(commit)?.into_iter().find(|f| f.path == path))
    }

    /// The per-file changes a set of commits made, for a combined diff.
    fn commits_changes(&self, commits: &[String]) -> IdeResult<Vec<RevisionChange>>;

    /// Changes between two revisions.
    fn diff_revisions(&self, from: &str, to: &str) -> IdeResult<Vec<ChangedFile>>;

    /// Files differing between `rev` and the worktree.
    fn diff_with_worktree(&self, rev: &str) -> IdeResult<Vec<ChangedFile>>;

    /// Per-file line counts of `diff_with_worktree`.
    fn numstat_with_worktree(&self, rev: &str) -> IdeResult<Vec<(String, u32, u32)>>;

    // ---- working-area writes ----

    /// Marks `paths` for commit: `git add`, `p4 edit`/`p4 add`. For a file a
    /// backend stores read-only until opened, this is checkout-on-edit too.
    fn stage(&self, paths: &[PathBuf]) -> IdeResult<()>;

    /// Reverses [`stage`](Self::stage) without touching the worktree
    /// (`git restore --staged`, `p4 revert -k` equivalent).
    fn unstage(&self, paths: &[PathBuf]) -> IdeResult<()>;

    /// Discards working-area changes: tracked paths return to the base,
    /// untracked ones are deleted (`git restore`/`clean`, `p4 revert`).
    fn discard(&self, paths: &[PathBuf]) -> IdeResult<()>;

    /// Records the staged/opened changes as a new change (`git commit`,
    /// `p4 submit`); returns its id. `encoding` resolves each file's text
    /// encoding (the caller knows the open documents' settings).
    fn commit(
        &self,
        message: &str,
        options: &CommitOptions,
        encoding: &dyn Fn(&Path) -> IdeResult<TextEncoding>,
    ) -> IdeResult<String>;

    /// What [`commit`](Self::commit) would record, without committing.
    fn pending_changes(
        &self,
        options: &CommitOptions,
        max_bytes: usize,
        encoding: &dyn Fn(&Path) -> IdeResult<TextEncoding>,
    ) -> IdeResult<Vec<PendingChange>>;

    // ---- shared actions a backend may support ----

    /// Update Project (`vcs.update`): brings the working copy up to date with the
    /// server (`svn update`, `p4 sync`), sending output lines to `output`. `paths`
    /// limits it to those files and folders (Update File / Update Directory); empty
    /// is the whole working copy. Returns how many files and folders it changed.
    /// Git's pull stays on [`Repo`].
    fn update(
        &self,
        _paths: &[PathBuf],
        _cancel: &CancellationToken,
        _output: &dyn Fn(String),
    ) -> IdeResult<UpdateSummary> {
        Err(IdeError::unavailable("this version control system cannot update the working copy"))
    }

    /// The branch widget's list: what the working copy can switch to
    /// (Subversion's `trunk`, `branches/*`, `tags/*`; Perforce streams), the
    /// current one marked. Empty when there is nothing to switch to.
    fn branches(&self) -> IdeResult<Vec<Branch>> {
        Ok(Vec::new())
    }

    /// Switches the working copy to one of [`branches`](Self::branches)
    /// (`svn switch`, `p4 switch`).
    fn switch_to(&self, _branch: &str) -> IdeResult<()> {
        Err(IdeError::unavailable("this version control system cannot switch branches"))
    }

    // ---- conflicts ----

    /// The merge editor's versions of conflicted `path`: base, yours and theirs.
    fn conflict_versions(&self, _path: &Path, _encoding: TextEncoding) -> IdeResult<MergeVersions> {
        Err(IdeError::unavailable("this version control system has no conflict versions"))
    }

    /// Resolves the conflicts of `paths` by taking one side whole (Accept Yours / Theirs).
    fn accept_conflict_side(&self, _paths: &[PathBuf], _side: ConflictSide) -> IdeResult<()> {
        Err(IdeError::unavailable("this version control system cannot accept a conflict side"))
    }

    /// Marks the conflicts of `paths` resolved with the files as they are on disk: after the
    /// merge editor saved (`git add`, `svn resolve --accept working`).
    fn mark_resolved(&self, paths: &[PathBuf]) -> IdeResult<()> {
        self.stage(paths)
    }

    /// What is in conflict at `path`, where a backend has more than text conflicts
    /// (Subversion's property and tree conflicts). Empty for Git: a conflicted file is a
    /// text conflict.
    fn conflict_details(&self, _path: &Path) -> IdeResult<Vec<ConflictDetail>> {
        Ok(Vec::new())
    }

    // ---- changelists the system keeps itself ----

    /// The working copy's own changelists (`svn changelist`, Perforce pending
    /// changes), which the Commit window shows for this root instead of the
    /// IDE's lists. `None` (Git) leaves the grouping to the IDE
    /// (`.openidea/changelists.json`).
    fn changelists(&self) -> IdeResult<Option<Vec<BackendChangelist>>> {
        Ok(None)
    }

    /// Creates an empty changelist and returns its id (`p4 change`; a
    /// Subversion list is its name, and exists once a file is moved to it).
    fn create_changelist(&self, _name: &str, _comment: &str) -> IdeResult<String> {
        Err(no_changelists())
    }

    /// Renames or re-describes changelist `id`.
    fn edit_changelist(&self, _id: &str, _name: &str, _comment: &str) -> IdeResult<()> {
        Err(no_changelists())
    }

    /// Deletes changelist `id`; its files go to the default list.
    fn delete_changelist(&self, _id: &str) -> IdeResult<()> {
        Err(no_changelists())
    }

    /// Moves `paths` to changelist `id` ([`crate::changelists::DEFAULT_ID`] is
    /// the default list): `svn changelist` / `--remove`, `p4 reopen -c`.
    fn move_to_changelist(&self, _paths: &[PathBuf], _id: &str) -> IdeResult<()> {
        Err(no_changelists())
    }

    // ---- IDE file operations ----

    /// The editor is about to make read-only `paths` writable (Make File
    /// Writable, or typing into a read-only file). A checkout backend opens
    /// them for edit (`p4 edit`, `svn lock` for `svn:needs-lock`) first.
    /// Returns whether that changed what [`status`](Self::status) reports.
    /// Git keeps files writable, so this is a no-op.
    fn open_for_edit(&self, _paths: &[PathBuf]) -> IdeResult<bool> {
        Ok(false)
    }

    /// Files or folders the IDE created (project tree New File, refactorings).
    /// A checkout backend opens them for add (`p4 add`); Git tracks new files
    /// by content, so this is a no-op. Called after the files exist on disk;
    /// a failure leaves them as ordinary untracked files.
    fn files_added(&self, _paths: &[PathBuf]) -> IdeResult<()> {
        Ok(())
    }

    /// Files or folders the IDE deleted (project tree Delete, refactorings).
    /// A checkout backend opens them for delete (`p4 delete`); Git records the
    /// deletion at commit time, but drops files that were only added from the
    /// index. Called after they are gone from disk.
    fn files_deleted(&self, _paths: &[PathBuf]) -> IdeResult<()> {
        Ok(())
    }

    /// Working copies of their own inside this one that the nested-folder search may not reach
    /// (Subversion's externals, also in skipped or deep folders). None by default.
    fn nested_roots(&self) -> Vec<PathBuf> {
        Vec::new()
    }

    /// A file or folder the IDE moved or renamed (project tree Rename/Move,
    /// refactorings). A checkout backend records the rename (`p4 move`) so
    /// history follows the file; Git moves the index entries, as `git mv` does.
    /// Called after `from` is at `to` on disk.
    fn file_moved(&self, _from: &Path, _to: &Path) -> IdeResult<()> {
        Ok(())
    }

    /// The concrete Git repository, when this backend is one — for the
    /// Git-only surface (branches, remotes, stash, rebase…). `None` for other
    /// backends; callers should degrade to hiding Git-only UI.
    fn as_git(&self) -> Option<&Repo> {
        None
    }
}

fn no_changelists() -> IdeError {
    IdeError::unavailable("this version control system keeps no changelists; the IDE does")
}

impl Backend for Repo {
    fn root(&self) -> &Path {
        Repo::root(self)
    }

    fn kind(&self) -> VcsKind {
        VcsKind::Git
    }

    fn file_bytes_at(&self, path: &Path, rev: Option<&str>) -> IdeResult<Option<Vec<u8>>> {
        Repo::file_bytes_at(self, path, rev)
    }

    fn log_details(&self, revision: &str) -> IdeResult<LogDetails> {
        Repo::log_details(self, revision)
    }

    fn conflict_versions(&self, path: &Path, encoding: TextEncoding) -> IdeResult<MergeVersions> {
        Repo::merge_versions(self, path, encoding)
    }

    fn accept_conflict_side(&self, paths: &[PathBuf], side: ConflictSide) -> IdeResult<()> {
        Repo::accept_conflict_side(self, paths, side)
    }

    fn status(&self) -> IdeResult<Vec<FileStatus>> {
        Repo::status(self)
    }

    fn status_paths(&self, paths: &[PathBuf]) -> IdeResult<Vec<FileStatus>> {
        Repo::status_paths(self, paths)
    }

    fn file_at(&self, path: &Path, rev: Option<&str>, encoding: TextEncoding) -> IdeResult<Option<String>> {
        Repo::file_at(self, path, rev, encoding)
    }

    fn file_mode_at(&self, path: &Path, rev: Option<&str>) -> IdeResult<Option<String>> {
        Repo::file_mode_at(self, path, rev)
    }

    fn diff_text(&self, path: &Path, staged: bool, encoding: TextEncoding) -> IdeResult<String> {
        Repo::diff_text(self, path, staged, encoding)
    }

    fn working_tree_patch(
        &self,
        path: Option<&Path>,
        against: Option<&str>,
        max_bytes: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<String> {
        Repo::working_tree_patch(self, path, against, max_bytes, cancel)
    }

    fn line_hunks(
        &self,
        path: &Path,
        current_text: &str,
        against_index: bool,
        encoding: TextEncoding,
    ) -> IdeResult<Vec<LineHunk>> {
        Repo::line_hunks(self, path, current_text, against_index, encoding)
    }

    fn blame(
        &self,
        path: &Path,
        text: Option<&str>,
        revision: Option<&str>,
        encoding: TextEncoding,
    ) -> IdeResult<Vec<BlameLine>> {
        Repo::blame(self, path, text, revision, encoding)
    }

    fn block_history(
        &self,
        path: &Path,
        text: Option<&str>,
        lines: (u32, u32),
        encoding: TextEncoding,
        cancel: &CancellationToken,
    ) -> IdeResult<BlockHistory> {
        Repo::block_history(self, path, text, lines, encoding, cancel)
    }

    fn log(&self, query: &LogQuery, cancel: &CancellationToken) -> IdeResult<Vec<Commit>> {
        Repo::log_cancellable(self, query, cancel)
    }

    fn commit_files(&self, commit: &str) -> IdeResult<Vec<ChangedFile>> {
        Repo::commit_files(self, commit)
    }

    fn commit_file_change(&self, commit: &str, path: &str) -> IdeResult<Option<ChangedFile>> {
        Repo::commit_file_change(self, commit, path)
    }

    fn commits_changes(&self, commits: &[String]) -> IdeResult<Vec<RevisionChange>> {
        Repo::commits_changes(self, commits)
    }

    fn diff_revisions(&self, from: &str, to: &str) -> IdeResult<Vec<ChangedFile>> {
        Repo::diff_revisions(self, from, to)
    }

    fn diff_with_worktree(&self, rev: &str) -> IdeResult<Vec<ChangedFile>> {
        Repo::diff_with_worktree(self, rev)
    }

    fn numstat_with_worktree(&self, rev: &str) -> IdeResult<Vec<(String, u32, u32)>> {
        Repo::numstat_with_worktree(self, rev)
    }

    fn stage(&self, paths: &[PathBuf]) -> IdeResult<()> {
        Repo::stage(self, paths)
    }

    fn unstage(&self, paths: &[PathBuf]) -> IdeResult<()> {
        Repo::unstage(self, paths)
    }

    fn files_deleted(&self, paths: &[PathBuf]) -> IdeResult<()> {
        let _scope = self.execution_scope();
        crate::write::forget_deleted_added(self, paths)
    }

    fn file_moved(&self, from: &Path, to: &Path) -> IdeResult<()> {
        Repo::move_index_entries(self, from, to, None).map(drop)
    }

    fn discard(&self, paths: &[PathBuf]) -> IdeResult<()> {
        Repo::discard(self, paths)
    }

    fn commit(
        &self,
        message: &str,
        options: &CommitOptions,
        encoding: &dyn Fn(&Path) -> IdeResult<TextEncoding>,
    ) -> IdeResult<String> {
        Repo::commit_with(self, message, options, encoding)
    }

    fn pending_changes(
        &self,
        options: &CommitOptions,
        max_bytes: usize,
        encoding: &dyn Fn(&Path) -> IdeResult<TextEncoding>,
    ) -> IdeResult<Vec<PendingChange>> {
        Repo::pending_changes(self, options, max_bytes, encoding)
    }

    fn as_git(&self) -> Option<&Repo> {
        Some(self)
    }
}
