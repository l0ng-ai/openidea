//! Opening the repository, caching the gitoxide handle and path helpers.

use crate::Repo;
use gix::bstr::{BStr, ByteSlice};
use ide_core::{IdeError, IdeResult};
use std::borrow::Cow;
use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

#[derive(serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DiffEntry {
    pub mode: String,
    /// The recorded commit for a gitlink, independent of the parent's object database.
    pub gitlink: Option<String>,
}

/// Converts any displayable gitoxide error into an [`IdeError`].
pub(crate) fn gx(e: impl std::fmt::Display) -> IdeError {
    IdeError::internal(format!("git: {e}"))
}

pub(crate) struct Cache {
    /// `None` after the repository was replaced or went away. gitoxide memory-maps packs, and
    /// reading a mapping whose volume was unmounted raises SIGBUS, so that handle is never reused.
    repo: Option<gix::ThreadSafeRepository>,
    /// The git and common directories `repo` was opened from.
    dirs: [PathBuf; 2],
    handles: Option<DirHandles>,
    files: [PathBuf; 4],
    stamp: Vec<Option<(SystemTime, u64)>>,
    /// `objects/pack` directory and its modification time. An external
    /// `git fetch`/`pull`/`repack` adds packs without touching the `files`
    /// above — watching the directory catches them (issue #1919).
    pack_dir: PathBuf,
    pack_stamp: Option<SystemTime>,
}

impl Cache {
    fn open(&mut self, repo: &Repo) -> IdeResult<gix::Repository> {
        if !self.handles.as_ref().is_some_and(|handles| handles.is_current(&self.dirs)) {
            self.repo = None;
            self.handles = None;
            // Before the repository is opened, so that losing the volume meanwhile is noticed.
            self.handles = DirHandles::open(&self.dirs);
            if self.handles.is_none() {
                // Without directory guards, a mapped pack cannot be reused across calls.
                return gix::open(&repo.git_dir).map_err(gx);
            }
        }
        let now = stamp(&self.files);
        let pack_now = pack_stamp(&self.pack_dir);
        if self.repo.is_none() || now != self.stamp || pack_now != self.pack_stamp {
            match gix::ThreadSafeRepository::open(&repo.git_dir) {
                Ok(fresh) => {
                    self.repo = Some(fresh);
                    self.stamp = now;
                    self.pack_stamp = pack_now;
                }
                Err(e) => {
                    // Retried on the next change, not on every call (which flooded the log).
                    self.stamp = now;
                    self.pack_stamp = pack_now;
                    repo.check_valid()?;
                    if self.repo.is_none() {
                        return Err(gx(e));
                    }
                    tracing::warn!("reopening repository failed: {e}");
                }
            }
        }
        Ok(self.repo.as_ref().ok_or_else(|| repo.stale_error())?.to_thread_local())
    }
}

fn cache_files(git_dir: &Path, common_dir: &Path) -> [PathBuf; 4] {
    [
        common_dir.join("config"),
        git_dir.join("config.worktree"),
        common_dir.join("config.worktree"),
        common_dir.join("packed-refs"),
    ]
}

pub(crate) fn stamp(files: &[PathBuf]) -> Vec<Option<(SystemTime, u64)>> {
    files
        .iter()
        .map(|f| {
            let metadata = std::fs::metadata(f).ok()?;
            Some((metadata.modified().ok()?, metadata.len()))
        })
        .collect()
}

/// Tells whether the repository's directories are still the ones its handle was opened from.
///
/// Comparing paths is not enough: a remounted volume can have the same device, inodes and
/// modification times. A descriptor opened before the unmount stays invalid after it.
#[cfg(unix)]
struct DirHandles {
    git: std::fs::File,
    common: Option<std::fs::File>,
    _slots: tokio::sync::SemaphorePermit<'static>,
}

#[cfg(unix)]
impl DirHandles {
    fn open(dirs: &[PathBuf; 2]) -> Option<Self> {
        // Shared by all projects. Leave room under macOS's 256-descriptor soft limit
        // for child-process pipes, sockets and the workbench's other files.
        static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(32);
        let separate = dirs[0] != dirs[1];
        let slots = SLOTS.try_acquire_many(if separate { 2 } else { 1 }).ok()?;
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        // Any other descriptor makes a normal unmount (Eject) fail because the volume is busy.
        #[cfg(target_os = "macos")]
        std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_EVTONLY);
        let git = options.open(&dirs[0]).ok()?;
        let common = if separate { Some(options.open(&dirs[1]).ok()?) } else { None };
        Some(Self { git, common, _slots: slots })
    }

    fn is_current(&self, dirs: &[PathBuf; 2]) -> bool {
        use std::os::unix::fs::MetadataExt;
        std::iter::once(&self.git).chain(&self.common).zip(dirs).all(|(held, dir)| {
            match (held.metadata(), std::fs::metadata(dir)) {
                (Ok(held), Ok(now)) => (held.dev(), held.ino()) == (now.dev(), now.ino()),
                _ => false,
            }
        })
    }
}

// ponytail: existence only, because an open directory handle blocks renaming it on Windows.
// A volume that returns between two calls goes unnoticed; compare file ids if that matters.
#[cfg(not(unix))]
struct DirHandles;

#[cfg(not(unix))]
impl DirHandles {
    fn open(dirs: &[PathBuf; 2]) -> Option<Self> {
        Self.is_current(dirs).then_some(Self)
    }

    fn is_current(&self, dirs: &[PathBuf; 2]) -> bool {
        dirs.iter().all(|dir| dir.is_dir())
    }
}

/// The pack directory's modification time: adding or removing a pack file
/// updates it. `None` when the directory can't be read.
fn pack_stamp(pack_dir: &Path) -> Option<SystemTime> {
    std::fs::metadata(pack_dir).ok()?.modified().ok()
}

pub(crate) fn discover(path: &Path) -> IdeResult<Option<Repo>> {
    let start = if path.is_file() { path.parent().unwrap_or(path) } else { path };
    let found = match gix::discover::upwards(start) {
        Ok((found, _trust)) => found,
        Err(e) => {
            use gix::discover::upwards::Error as E;
            return match e.downcast_any_ref::<E>() {
                Some(
                    E::NoGitRepository { .. }
                    | E::NoGitRepositoryWithinCeiling { .. }
                    | E::NoGitRepositoryWithinFs { .. },
                ) => Ok(None),
                _ => Err(gx(e)),
            };
        }
    };
    // Opened like `gix()` reopens it, not with `ThreadSafeRepository::discover`: that picks the
    // options for the folder owner's trust, and for a repository another user owns (reduced trust)
    // they cap the object database at 32 pack indices. A repository with more packs then fails to
    // read any object, so `HEAD` doesn't resolve (#7138). Trust is still decided per repository.
    let (git_dir, worktree) = found.into_repository_and_work_tree_directories();
    let repo = gix::open(worktree.unwrap_or(git_dir)).map_err(gx)?;
    let Some(workdir) = repo.workdir() else {
        // Bare repositories have no worktree to show changes for.
        return Ok(None);
    };
    let root = absolute(workdir)?;
    let git_dir = absolute(repo.git_dir())?;
    let common_dir = absolute(repo.common_dir())?;
    let files = cache_files(&git_dir, &common_dir);
    let pack_dir = common_dir.join("objects").join("pack");
    let dirs = [git_dir.clone(), common_dir];
    let cache = Cache { stamp: Vec::new(), files, repo: None, handles: None, dirs, pack_stamp: None, pack_dir };
    Ok(Some(Repo {
        execution_allowed: std::sync::atomic::AtomicBool::new(false),
        git_executable: std::sync::RwLock::new(crate::opening_git_executable()),
        #[cfg(unix)]
        device: device(&root),
        root,
        git_dir,
        inner: std::sync::Mutex::new(cache),
        ignored: Default::default(),
        cli_status: Default::default(),
        untracked_folders: Default::default(),
        stale: std::sync::atomic::AtomicBool::new(false),
        automatic_shelf: Default::default(),
        log_index: Default::default(),
        ref_decorations: Default::default(),
        log_signatures: Default::default(),
        conflict_mutation: Default::default(),
        amend_recovery: Default::default(),
        incoming_observations: Default::default(),
        blames: Default::default(),
        mailmaps: Default::default(),
        mailmap_dirty: std::sync::atomic::AtomicBool::new(true),
        line_endings: Default::default(),
    }))
}

fn is_gone(path: &Path) -> bool {
    matches!(path.try_exists(), Ok(false))
}

#[cfg(unix)]
fn device(path: &Path) -> Option<u64> {
    std::fs::metadata(path).ok().map(|m| std::os::unix::fs::MetadataExt::dev(&m))
}

pub(crate) fn absolute(p: &Path) -> IdeResult<PathBuf> {
    let p = if p.is_absolute() { p.to_path_buf() } else { std::env::current_dir()?.join(p) };
    // Lexically clean `.`/`..` without resolving symlinks, keeping the caller's spelling.
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    Ok(out)
}

impl Repo {
    pub(crate) fn stale_error(&self) -> IdeError {
        IdeError::unavailable(format!("git repository is no longer valid: {}", self.root.display()))
    }

    /// Verifies that the worktree root and its git directory exist on disk. A missing one marks
    /// the repository stale and is logged once; when both are back (a drive reconnected, `git
    /// worktree repair`), the mark is cleared, so a stale repository costs two `stat`s per check.
    pub fn check_valid(&self) -> IdeResult<()> {
        use std::sync::atomic::Ordering;
        if self.root.is_dir() && self.git_dir.is_dir() {
            if self.stale.swap(false, Ordering::AcqRel) {
                tracing::info!("git repository is valid again: {}", self.root.display());
            }
            return Ok(());
        }
        if !self.stale.swap(true, Ordering::AcqRel) {
            tracing::warn!(
                "git repository is no longer valid, skipping it until it is back: worktree {}, git dir {}",
                self.root.display(),
                self.git_dir.display()
            );
        }
        Err(self.stale_error())
    }

    /// A linked worktree Git removed (`git worktree remove`, `prune`): its folder and its entry in
    /// the main repository's `worktrees` folder are certainly gone, and that repository still
    /// opens. One that is only unreachable (its drive away, a folder that can't be read, the main
    /// repository gone with it) is not.
    pub fn is_unregistered_worktree(&self) -> bool {
        is_gone(&self.git_dir) && self.is_deleted_worktree(false)
    }

    /// [`Self::is_unregistered_worktree`], or with `or_prunable` also one whose folder is gone while
    /// Git still registers it, as when it was deleted without Git. Not one that is locked, or may be
    /// on a drive that is away.
    pub fn is_deleted_worktree(&self, or_prunable: bool) -> bool {
        if !is_gone(&self.root) {
            return false;
        }
        let [git_dir, common_dir] = self.inner.lock().unwrap_or_else(|p| p.into_inner()).dirs.clone();
        if git_dir == common_dir || git_dir.parent() != Some(common_dir.join("worktrees").as_path()) {
            return false;
        }
        // As in Restricted Mode, ignore repository configuration.
        let options = gix::open::Options::default().filter_config_section(|_| false);
        let Ok(main) = gix::open_opts(&common_dir, options) else { return false };
        let Ok(trees) = main.worktrees() else { return false };
        for tree in &trees {
            // Without the `..` of a relative registration (`worktree.useRelativePaths`).
            let Some(at) = tree.base().ok().and_then(|base| absolute(&base).ok()) else { return false };
            // A different registration can now own this path (git worktree move), even while its
            // drive is disconnected.
            if at == self.root {
                return or_prunable && !tree.is_locked() && self.is_drive_present();
            }
        }
        is_gone(&git_dir)
    }

    /// Whether the file system the missing worktree was on is there: Git calls a worktree on an
    /// ejected drive prunable too.
    #[cfg(unix)]
    fn is_drive_present(&self) -> bool {
        let left = self.root.ancestors().skip(1).find(|dir| dir.is_dir()).and_then(device);
        left.is_some() && left == self.device
    }

    /// Nothing here identifies the drive.
    #[cfg(not(unix))]
    fn is_drive_present(&self) -> bool {
        false
    }

    /// A thread-local gitoxide handle; reopened when configuration or packed refs change.
    /// gitoxide's packed-ref snapshot only reloads for a newer mtime, which a replacement may preserve.
    /// A volume lost after this returns can still raise SIGBUS in the caller: gitoxide can't read
    /// packs without mapping them.
    pub(crate) fn gix(&self) -> IdeResult<gix::Repository> {
        let _scope = self.execution_scope();
        self.check_valid()?;
        if !self.execution_allowed.load(std::sync::atomic::Ordering::Acquire) {
            return gix::open_opts(&self.git_dir, gix::open::Options::default().filter_config_section(|_| false))
                .map_err(gx);
        }
        let mut cache = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let mut repo = cache.open(self)?;
        repo.object_cache_size_if_unset(4 * 1024 * 1024);
        Ok(repo)
    }

    /// Repository-relative path with `/` separators. Accepts absolute paths inside the
    /// worktree or paths already relative to it.
    pub(crate) fn rel_path(&self, path: &Path) -> IdeResult<String> {
        let _scope = self.execution_scope();
        Ok(self.index_spelling(self.given_rel_path(path)?))
    }

    /// Where HEAD has the file at `rel` when it lacks `rel`: the source of a staged rename, as
    /// status reports it in `renamed_from`. Only a path that the index has and HEAD lacks pays for
    /// comparing HEAD's tree with the index; a failure there counts as no rename.
    pub(crate) fn committed_path(&self, rel: &str) -> Option<String> {
        let lookup = || -> IdeResult<Option<String>> {
            let repo = self.gix()?;
            let index = repo.index_or_empty().map_err(gx)?;
            if rel.is_empty() || index.entry_by_path(rel.as_bytes().as_bstr()).is_none() {
                return Ok(None);
            }
            let Some(tree) = tree_of(&repo, "HEAD")? else { return Ok(None) };
            if tree.lookup_entry_by_path(Path::new(rel)).map_err(gx)?.is_some() {
                return Ok(None);
            }
            let mut source = None;
            repo.tree_index_status(&tree.id, &index, None, crate::status::staged_renames(), |change, _, _| {
                use gix::diff::index::ChangeRef;
                if let ChangeRef::Rewrite { source_location, location, copy: false, .. } = change
                    && location.as_ref() == rel.as_bytes()
                {
                    source = Some(to_string(source_location.as_ref()));
                    return Ok(std::ops::ControlFlow::Break(()));
                }
                Ok(std::ops::ControlFlow::Continue(()))
            })
            .map_err(gx)?;
            Ok(source)
        };
        lookup().unwrap_or_else(|e| {
            tracing::debug!("no committed name for {rel}: {}", e.message);
            None
        })
    }

    /// The blob of `path` at `rev`. A revision may spell a file differently from the index (a
    /// case-only rename staged or made since it): the spelling given wins when the revision has
    /// it, the index's spelling is the fallback.
    pub(crate) fn blob_of(&self, path: &Path, rev: &str) -> IdeResult<Option<Vec<u8>>> {
        let repo = self.gix()?;
        let given = self.given_rel_path(path)?;
        let indexed = self.index_spelling(given.clone());
        if !rev.starts_with(':')
            && indexed != given
            && let Some(bytes) = blob_at(&repo, &given, rev)?
        {
            return Ok(Some(bytes));
        }
        blob_at(&repo, &indexed, rev)
    }

    /// Bytes of the selected commit or index entry, bounded before loading its blob. An LFS pointer
    /// is resolved to the content it stands for.
    pub fn file_bytes_at_bounded(&self, path: &Path, rev: &str, max: usize) -> IdeResult<Option<Vec<u8>>> {
        let _scope = self.execution_scope();
        let repo = self.gix()?;
        let given = self.given_rel_path(path)?;
        let indexed = self.index_spelling(given.clone());
        let Some((mode, id)) = revision_entry(&repo, &given, &indexed, rev)? else { return Ok(None) };
        if !mode.is_blob_or_symlink() {
            return Ok(None);
        }
        if let Some(header) = repo.try_find_header(id).map_err(gx)? {
            if header.size() > max as u64 {
                return Err(IdeError::invalid(format!("{} is too large to preview", path.display())));
            }
            let data = repo.find_object(id).map_err(gx)?.detach().data;
            return self.resolve_lfs(data, path, max).map(Some);
        }
        // A partial clone may only have the tree. Keep Git's on-demand fetch under
        // the repository's execution policy and cap the bytes captured from it.
        let args = ["cat-file", "blob", &id.to_string()];
        let out = crate::cli::run_bounded(self.root(), &args, &ide_core::CancellationToken::new(), max)?;
        self.resolve_lfs(out.stdout, path, max).map(Some)
    }

    pub fn diff_entry_at(&self, path: &Path, rev: &str) -> IdeResult<Option<DiffEntry>> {
        let _scope = self.execution_scope();
        let repo = self.gix()?;
        let given = self.given_rel_path(path)?;
        let indexed = self.index_spelling(given.clone());
        if rev == "WT" {
            if let Some(mode) = worktree_mode(self.root(), &indexed)? {
                return Ok(Some(DiffEntry { mode, gitlink: None }));
            }
            let at_index = entry_at(&repo, &indexed, ":0")?.is_some_and(|(mode, _)| mode.is_commit());
            let at_head =
                || entry_at(&repo, &given, "HEAD").map(|entry| entry.is_some_and(|(mode, _)| mode.is_commit()));
            if !at_index && !at_head()? {
                return Ok(None);
            }
            let gitlink = self
                .initialized_submodule(Path::new(&indexed))
                .and_then(|path| Self::discover(&path).ok().flatten().filter(|child| child.root() == path))
                .and_then(|child| child.head().ok()?.1);
            return Ok(Some(DiffEntry { mode: "160000".into(), gitlink }));
        }
        let entry = revision_entry(&repo, &given, &indexed, rev)?;
        Ok(entry.map(|(mode, id)| DiffEntry {
            mode: format!("{:o}", mode.value()),
            gitlink: mode.is_commit().then(|| id.to_string()),
        }))
    }

    /// `path` relative to the worktree, spelled as given but for Unicode composition ([`Self::git_spelling`]).
    pub(crate) fn given_rel_path(&self, path: &Path) -> IdeResult<String> {
        let rel = self.literal_rel_path(path)?;
        Ok(match self.git_spelling(Path::new(&rel)) {
            Cow::Owned(composed) => composed.to_string_lossy().into_owned(),
            Cow::Borrowed(_) => rel,
        })
    }

    /// `path` relative to the worktree, spelled exactly as given.
    pub(crate) fn literal_rel_path(&self, path: &Path) -> IdeResult<String> {
        let rel = if path.is_absolute() {
            self.strip_root(path)
                .ok_or_else(|| IdeError::invalid(format!("{} is outside the repository", path.display())))?
        } else {
            path.to_path_buf()
        };
        let mut parts: Vec<String> = Vec::new();
        for c in rel.components() {
            match c {
                Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
                Component::CurDir => {}
                Component::ParentDir => {
                    if parts.pop().is_none() {
                        return Err(IdeError::invalid(format!("{} is outside the repository", path.display())));
                    }
                }
                _ => return Err(IdeError::invalid(format!("invalid path {}", path.display()))),
            }
        }
        Ok(parts.join("/"))
    }

    /// `rel` with its names precomposed (NFC) where Git precomposes them ([`precomposes_unicode`]):
    /// Finder and the other macOS file APIs write names decomposed, and Git stores and matches the
    /// composed form.
    pub(crate) fn git_spelling<'a>(&self, rel: &'a Path) -> Cow<'a, Path> {
        match gix::utils::str::precompose_path(rel.into()) {
            Cow::Owned(composed) if self.gix().is_ok_and(|repo| precomposes_unicode(&repo)) => Cow::Owned(composed),
            _ => Cow::Borrowed(rel),
        }
    }

    /// `rel` as the index spells it. On a case-insensitive worktree (`core.ignoreCase`) the
    /// IDE names a file the way the disk does, which differs from its index entry after a
    /// case-only rename of it or a parent directory; git's pathspecs and tree lookups are
    /// case-sensitive and only find the index's spelling.
    fn index_spelling(&self, rel: String) -> String {
        if rel.is_empty() {
            return rel;
        }
        let Ok(repo) = self.gix() else { return rel };
        if !ignores_case(&repo) {
            return rel;
        }
        let Ok(index) = repo.index_or_empty() else { return rel };
        index_spelling(&index, &rel).unwrap_or(rel)
    }

    /// Appends the index's spelling for any path in `rels` whose ASCII case differs from the
    /// index on a case-insensitive worktree (`core.ignoreCase`), so case-sensitive pathspecs
    /// (such as `git status --literal-pathspecs`) find tracked entries while keeping the disk
    /// spelling for untracked files.
    pub(crate) fn include_index_spellings(&self, rels: &mut Vec<String>) {
        if rels.is_empty() || rels.iter().any(String::is_empty) {
            return;
        }
        let Ok(repo) = self.gix() else { return };
        if !ignores_case(&repo) {
            return;
        }
        let Ok(index) = repo.index_or_empty() else { return };
        let mut extra = Vec::new();
        for rel in rels.iter() {
            if let Some(spelled) = index_spelling(&index, rel)
                && !rels.iter().any(|existing| existing == &spelled)
                && !extra.iter().any(|existing| existing == &spelled)
            {
                extra.push(spelled);
            }
        }
        rels.extend(extra);
    }

    fn strip_root(&self, path: &Path) -> Option<PathBuf> {
        if let Ok(rel) = path.strip_prefix(&self.root) {
            return Some(rel.to_path_buf());
        }
        // Different spelling of the same location (symlinks, /var vs /private/var).
        let canon_root = ide_core::canonicalize(&self.root).ok()?;
        if let Ok(rel) = path.strip_prefix(&canon_root) {
            return Some(rel.to_path_buf());
        }
        // Canonicalize the deepest existing ancestor (the file itself may be deleted).
        let mut existing = path.to_path_buf();
        let mut tail: Vec<std::ffi::OsString> = Vec::new();
        loop {
            if let Ok(canon) = ide_core::canonicalize(&existing) {
                let mut rel = canon.strip_prefix(&canon_root).ok()?.to_path_buf();
                for t in tail.iter().rev() {
                    rel.push(t);
                }
                return Some(rel);
            }
            tail.push(existing.file_name()?.to_os_string());
            if !existing.pop() {
                return None;
            }
        }
    }

    /// Absolute path for a repository-relative path.
    pub(crate) fn abs_path(&self, rel: &str) -> PathBuf {
        let _scope = self.execution_scope();
        let mut p = self.root.clone();
        for part in rel.split('/').filter(|s| !s.is_empty()) {
            p.push(part);
        }
        p
    }
}

/// Whether the worktree's file system ignores case, as `git init`/`clone` recorded it.
pub(crate) fn ignores_case(repo: &gix::Repository) -> bool {
    repo.config_snapshot().boolean("core.ignoreCase").unwrap_or(false)
}

/// Whether Git precomposes the names it reads from the disk and is given (`core.precomposeUnicode`,
/// which `git init`/`clone` turn on for macOS file systems; other platforms' Git ignores it).
pub(crate) fn precomposes_unicode(repo: &gix::Repository) -> bool {
    cfg!(target_os = "macos") && repo.config_snapshot().boolean("core.precomposeUnicode").unwrap_or(false)
}

/// The index's spelling of the file or directory `rel` when it differs only in ASCII case
/// (git's own case folding), `None` when the index has `rel` as spelled or not at all.
pub(crate) fn index_spelling(index: &gix::index::State, rel: &str) -> Option<String> {
    let rel = rel.as_bytes();
    if index.entry_by_path(rel.as_bstr()).is_some() {
        return None;
    }
    let mut found = None;
    for entry in index.entries() {
        let path: &[u8] = entry.path(index);
        let spelled = match path.len().cmp(&rel.len()) {
            std::cmp::Ordering::Equal => path,
            std::cmp::Ordering::Greater if path[rel.len()] == b'/' => &path[..rel.len()],
            _ => continue,
        };
        if spelled == rel {
            return None;
        }
        if found.is_none() && spelled.eq_ignore_ascii_case(rel) {
            found = Some(spelled.to_str_lossy().into_owned());
        }
    }
    found
}

/// The mode a worktree file would be committed with (`100755` when executable,
/// `100644` otherwise, `120000` for a symlink), `None` when `abs` is not a file.
/// On filesystems without an executable bit git can't record one, so it is `100644`.
pub(crate) fn worktree_mode(root: &Path, rel: &str) -> IdeResult<Option<String>> {
    let meta = match std::fs::symlink_metadata(root.join(rel)) {
        Ok(m) => m,
        Err(_) => return Ok(None),
    };
    if meta.file_type().is_symlink() {
        return Ok(Some("120000".to_owned()));
    }
    if !meta.is_file() {
        return Ok(None);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Ok(Some(if meta.permissions().mode() & 0o111 != 0 { "100755" } else { "100644" }.to_owned()))
    }
    #[cfg(not(unix))]
    Ok(Some("100644".to_owned()))
}

/// The entry's mode of `rel` at `rev` as git prints it (`100644`, `100755`, `120000`,
/// `160000`…), `None` when the path is absent there. Same `rev` rules as [`blob_at`].
pub(crate) fn mode_at(repo: &gix::Repository, rel: &str, rev: &str) -> IdeResult<Option<String>> {
    Ok(entry_at(repo, rel, rev)?.map(|(mode, _)| format!("{:o}", mode.value())))
}

/// Prefer the spelling in the revision to a later case-only rename in the index.
pub(crate) fn revision_entry(
    repo: &gix::Repository,
    given: &str,
    indexed: &str,
    rev: &str,
) -> IdeResult<Option<(gix::objs::tree::EntryMode, gix::ObjectId)>> {
    if !rev.starts_with(':')
        && indexed != given
        && let Some(entry) = entry_at(repo, given, rev)?
    {
        return Ok(Some(entry));
    }
    entry_at(repo, indexed, rev)
}

fn entry_at(
    repo: &gix::Repository,
    rel: &str,
    rev: &str,
) -> IdeResult<Option<(gix::objs::tree::EntryMode, gix::ObjectId)>> {
    if let Some(stage) = rev.strip_prefix(':') {
        let stage = match stage {
            "" | "0" => gix::index::entry::Stage::Unconflicted,
            "1" => gix::index::entry::Stage::Base,
            "2" => gix::index::entry::Stage::Ours,
            "3" => gix::index::entry::Stage::Theirs,
            other => return Err(IdeError::invalid(format!("invalid index stage :{other}"))),
        };
        let index = repo.index_or_empty().map_err(gx)?;
        let Some(entry) = index.entry_by_path_and_stage(BStr::new(rel.as_bytes()), stage) else {
            return Ok(None);
        };
        return Ok(entry.mode.to_tree_entry_mode().map(|mode| (mode, entry.id)));
    }
    let Some(tree) = tree_of(repo, rev)? else { return Ok(None) };
    let Some(entry) = tree.lookup_entry_by_path(Path::new(rel)).map_err(gx)? else {
        return Ok(None);
    };
    if !entry.mode().is_blob_or_symlink() && !entry.mode().is_commit() {
        return Ok(None);
    }
    Ok(Some((entry.mode(), entry.oid().to_owned())))
}

/// Blob content of `rel` at `rev`. `rev` is a revision (`HEAD`, a branch, an id) or
/// `:N` for index stage N (`:` / `:0` = the merged index entry).
pub(crate) fn blob_at(repo: &gix::Repository, rel: &str, rev: &str) -> IdeResult<Option<Vec<u8>>> {
    if let Some(stage) = rev.strip_prefix(':') {
        let stage = match stage {
            "" | "0" => gix::index::entry::Stage::Unconflicted,
            "1" => gix::index::entry::Stage::Base,
            "2" => gix::index::entry::Stage::Ours,
            "3" => gix::index::entry::Stage::Theirs,
            other => return Err(IdeError::invalid(format!("invalid index stage :{other}"))),
        };
        let index = repo.index_or_empty().map_err(gx)?;
        let Some(entry) = index.entry_by_path_and_stage(BStr::new(rel.as_bytes()), stage) else {
            return Ok(None);
        };
        if entry.mode.is_submodule() {
            return Ok(None);
        }
        return blob_data(repo, entry.id).map(Some);
    }
    let tree = match tree_of(repo, rev)? {
        Some(t) => t,
        None => return Ok(None),
    };
    let Some(entry) = tree.lookup_entry_by_path(Path::new(rel)).map_err(gx)? else {
        return Ok(None);
    };
    if !entry.mode().is_blob_or_symlink() {
        return Ok(None);
    }
    blob_data(repo, entry.oid().to_owned()).map(Some)
}

/// A blob's bytes. Partial clones (`--filter=blob:none`) lack blobs until git
/// fetches them on demand, which gix doesn't do, so a missing one is read
/// through the git CLI.
pub(crate) fn blob_data(repo: &gix::Repository, id: gix::ObjectId) -> IdeResult<Vec<u8>> {
    match repo.find_object(id) {
        Ok(obj) => Ok(obj.detach().data),
        Err(e) => {
            let root = repo.workdir().unwrap_or_else(|| repo.git_dir());
            match crate::cli::run(root, &["cat-file", "blob", &id.to_string()], None) {
                Ok(out) => Ok(out.stdout),
                Err(_) => Err(gx(e)),
            }
        }
    }
}

/// Tree of a revision; `None` for an unborn `HEAD`.
pub(crate) fn tree_of<'r>(repo: &'r gix::Repository, rev: &str) -> IdeResult<Option<gix::Tree<'r>>> {
    if rev == "HEAD" {
        let head = repo.head().map_err(gx)?;
        if head.is_unborn() {
            return Ok(None);
        }
    }
    let id = resolve(repo, rev)?;
    let tree = repo.find_object(id).map_err(gx)?.peel_to_tree().map_err(gx)?;
    Ok(Some(tree))
}

/// What the symbolic link at `rel` points to inside `tree`; `None` when `rel` is not a link
/// there. Git stores only the target path, so the target is followed through this tree
/// (links on the way included), never the working tree, which may have moved on.
pub(crate) fn link_target(repo: &gix::Repository, tree: &gix::Tree<'_>, rel: &str) -> Option<crate::LinkTarget> {
    use crate::LinkTarget;
    let entry = tree.lookup_entry_by_path(Path::new(rel)).ok()??;
    if !entry.mode().is_link() {
        return None;
    }
    // Real directories resolved so far, and the components still to walk.
    let mut dir: Vec<String> = rel.split('/').map(str::to_owned).collect();
    dir.pop();
    let mut pending: Vec<String> = Vec::new();
    let mut link = entry.oid().to_owned();
    let mut hops = 0;
    loop {
        let Ok(target) = blob_data(repo, link) else { return Some(LinkTarget::Unresolved) };
        let target = target.to_str_lossy();
        if target.is_empty() || target.starts_with('/') || target.starts_with('\\') {
            return Some(LinkTarget::Unresolved);
        }
        // `pending` is a stack: the target is walked first, then whatever followed the link.
        pending.extend(target.rsplit('/').map(str::to_owned));
        loop {
            let Some(component) = pending.pop() else { return Some(LinkTarget::Dir) };
            match component.as_str() {
                "" | "." => continue,
                ".." => {
                    if dir.pop().is_none() {
                        return Some(LinkTarget::Unresolved);
                    }
                    continue;
                }
                _ => {}
            }
            let path = if dir.is_empty() { component.clone() } else { format!("{}/{component}", dir.join("/")) };
            let Ok(Some(entry)) = tree.lookup_entry_by_path(Path::new(&path)) else {
                return Some(LinkTarget::Unresolved);
            };
            let mode = entry.mode();
            if mode.is_link() {
                hops += 1;
                if hops > 40 {
                    return Some(LinkTarget::Unresolved);
                }
                link = entry.oid().to_owned();
                break;
            }
            if mode.is_tree() || mode.is_commit() {
                dir.push(component);
            } else if pending.iter().all(|c| c.is_empty() || c == ".") {
                return Some(LinkTarget::File);
            } else {
                return Some(LinkTarget::Unresolved);
            }
        }
    }
}

/// Resolves a revision spec to an object id.
pub(crate) fn resolve(repo: &gix::Repository, rev: &str) -> IdeResult<gix::ObjectId> {
    repo.rev_parse_single(BStr::new(rev.as_bytes()))
        .map(|id| id.detach())
        .map_err(|e| IdeError::not_found(format!("unknown revision {rev}: {e}")))
}

/// Whether `rel` (or one of its parent directories) is git-ignored.
pub(crate) fn is_ignored(repo: &gix::Repository, rel: &str) -> IdeResult<bool> {
    let index = repo.index_or_empty().map_err(gx)?;
    let mut excludes = repo
        .excludes(&index, None, gix::worktree::stack::state::ignore::Source::WorktreeThenIdMappingIfNotSkipped)
        .map_err(gx)?;
    let parts: Vec<&str> = rel.split('/').collect();
    for i in 1..=parts.len() {
        let prefix = parts[..i].join("/");
        let mode = if i == parts.len() { None } else { Some(gix::index::entry::Mode::DIR) };
        let platform = excludes.at_entry(prefix.as_bytes().as_bstr(), mode).map_err(gx)?;
        if platform.is_excluded() {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn to_string(b: &BStr) -> String {
    b.to_str_lossy().into_owned()
}

/// The encoding `commit`'s `encoding` header names (`i18n.commitEncoding` when it was made), when
/// it is one other than UTF-8 that the IDE can decode.
pub(crate) fn commit_encoding(commit: &gix::Commit<'_>) -> Option<&'static encoding_rs::Encoding> {
    let label = commit.decode().ok()?.encoding?;
    encoding_rs::Encoding::for_label(label.trim()).filter(|encoding| *encoding != encoding_rs::UTF_8)
}

/// Text of a commit (its message or a name in it) decoded from `encoding`, as `git log
/// --encoding=UTF-8` shows it.
pub(crate) fn commit_text(text: &BStr, encoding: Option<&'static encoding_rs::Encoding>) -> String {
    match encoding {
        Some(encoding) => encoding.decode_without_bom_handling(text).0.into_owned(),
        None => to_string(text),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::Command;
    use std::sync::Arc;

    fn run(cmd: &mut Command) {
        assert!(cmd.status().unwrap().success(), "{cmd:?}");
    }

    /// Only a folder that is certainly gone from a drive that is still there counts as deleted.
    #[cfg(unix)]
    #[test]
    fn unreachable_worktrees_are_not_deleted() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (main, parent) = (base.join("main"), base.join("worktrees"));
        let linked = parent.join("linked");
        run(Command::new("git").args(["init", "-q", "-b", "main"]).arg(&main));
        let git = |args: &[&str]| run(Command::new("git").current_dir(&main).args(args));
        git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
        git(&["worktree", "add", "-q", "--detach", linked.to_str().unwrap()]);
        let mut repo = Repo::discover(&linked).unwrap().unwrap();
        assert!(!repo.is_deleted_worktree(true));

        // No permission to look.
        std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o000)).unwrap();
        let deleted = repo.is_deleted_worktree(true);
        std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!deleted);

        std::fs::rename(&linked, base.join("away")).unwrap();
        assert!(repo.is_deleted_worktree(true) && !repo.is_deleted_worktree(false));
        let gitfile = main.join(".git/worktrees/linked/gitdir");
        std::fs::write(&gitfile, "../../../../worktrees/linked/.git\n").unwrap();
        assert!(repo.is_deleted_worktree(true), "registered with a relative path");
        git(&["worktree", "lock", linked.to_str().unwrap()]);
        assert!(!repo.is_deleted_worktree(true), "locked");
        git(&["worktree", "unlock", linked.to_str().unwrap()]);
        // It was on another drive, which is not mounted.
        let device = repo.device;
        repo.device = device.map(|device| device + 1);
        assert!(!repo.is_deleted_worktree(true));
        repo.device = device;

        std::fs::rename(base.join("away"), &linked).unwrap();
        git(&["worktree", "move", linked.to_str().unwrap(), base.join("moved").to_str().unwrap()]);
        assert!(!repo.is_deleted_worktree(true), "moved with Git");

        // Not a linked worktree.
        let repo = Repo::discover(&main).unwrap().unwrap();
        std::fs::rename(&main, base.join("main-moved")).unwrap();
        assert!(!repo.is_deleted_worktree(true));
    }

    /// The Git Log filters a short name that is both a tag and a local branch by git's own
    /// disambiguated forms (`git rev-parse --abbrev-ref=strict`): `tags/<name>`, `heads/<name>`,
    /// or the full ref when another ref takes those.
    #[test]
    fn resolves_disambiguated_short_names_of_a_tag_and_branch_sharing_a_name() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        run(Command::new("git").args(["init", "-q", "-b", "main"]).arg(&root));
        let git = |args: &[&str]| {
            let out = Command::new("git").current_dir(&root).args(args).output().unwrap();
            assert!(out.status.success(), "{args:?}");
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        for message in ["one", "two"] {
            git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message]);
        }
        git(&["tag", "release"]);
        git(&["branch", "release", "HEAD~1"]);
        let tag = git(&["rev-parse", "refs/tags/release"]);
        let branch = git(&["rev-parse", "refs/heads/release"]);
        assert_ne!(tag, branch);
        let repo = discover(&root).unwrap().unwrap().gix().unwrap();
        assert_eq!(resolve(&repo, "tags/release").unwrap().to_string(), tag);
        assert_eq!(resolve(&repo, "heads/release").unwrap().to_string(), branch);
        assert_eq!(resolve(&repo, "refs/heads/release").unwrap().to_string(), branch);
    }

    /// More pack indices than the 32 slots `gix` gives a repository another user owns (#7138). The
    /// owner can't be changed in a test, so this pins that discovery opens with slots sized by the
    /// pack directory: objects in every pack stay readable through the cached handle.
    #[test]
    fn a_repository_with_many_packs_reads_objects_from_all_of_them() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        run(Command::new("git").args(["init", "-q", "-b", "main"]).arg(&root));
        let git = |args: &[&str]| {
            let out = Command::new("git").current_dir(&root).args(args).output().unwrap();
            assert!(out.status.success(), "{args:?}");
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        git(&["config", "gc.auto", "0"]);
        git(&["config", "maintenance.auto", "false"]);
        let mut oids = Vec::new();
        for i in 0..40 {
            std::fs::write(root.join(format!("f{i}.txt")), format!("{i}\n")).unwrap();
            git(&["add", "."]);
            git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", &format!("c{i}")]);
            oids.push(git(&["rev-parse", "HEAD"]));
            let mut pack = Command::new("git")
                .current_dir(&root)
                .args(["pack-objects", "-q", "--revs", ".git/objects/pack/pack"])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .spawn()
                .unwrap();
            use std::io::Write;
            let range = if i == 0 { "HEAD\n" } else { "HEAD\n^HEAD~1\n" };
            pack.stdin.take().unwrap().write_all(range.as_bytes()).unwrap();
            assert!(pack.wait().unwrap().success());
            git(&["prune-packed"]);
        }
        let packs = std::fs::read_dir(root.join(".git/objects/pack"))
            .unwrap()
            .filter(|e| e.as_ref().unwrap().path().extension().is_some_and(|x| x == "idx"))
            .count();
        assert!(packs > 32, "{packs} pack indices");
        let repo = discover(&root).unwrap().unwrap();
        let gix = repo.gix().unwrap();
        assert_eq!(gix.head_id().unwrap().to_string(), *oids.last().unwrap());
        for oid in &oids {
            gix.find_commit(gix::ObjectId::from_hex(oid.as_bytes()).unwrap()).unwrap();
        }
    }

    /// What a remounted volume looks like: every path and modification time is the same, but
    /// the files that the old handle mapped are gone. `tests/volume_loss.rs` does it for real.
    #[test]
    fn a_replaced_repository_is_reopened_even_when_its_stamps_are_the_same() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        let copy = tmp.path().join("copy");
        run(Command::new("git").args(["init", "-q"]).arg(&root));
        let repo = discover(&root).unwrap().unwrap();
        repo.set_execution_allowed(true);
        let store = || repo.gix().unwrap().objects.store();
        let stamps = || {
            let cache = repo.inner.lock().unwrap();
            (stamp(&cache.files), pack_stamp(&cache.pack_dir))
        };
        let (first, before) = (store(), stamps());
        assert!(Arc::ptr_eq(&first, &store()), "an unchanged repository keeps its handle");

        run(Command::new("cp").arg("-pR").arg(&root).arg(&copy));
        std::fs::rename(&root, tmp.path().join("old")).unwrap();
        assert!(repo.gix().is_err());
        assert!(repo.gix().is_err());
        std::fs::rename(&copy, &root).unwrap();

        assert_eq!(stamps(), before, "the stamps must not be what triggers the reopen");
        let second = store();
        assert!(!Arc::ptr_eq(&first, &second), "the handle to the replaced repository was reused");
        assert!(Arc::ptr_eq(&second, &store()), "it is reopened once");
    }
}
