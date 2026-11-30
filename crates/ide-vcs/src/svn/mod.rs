pub mod cli;
pub mod types;
pub mod xml;

pub use cli::{
    SvnCliConfig, clear_auth_cache, default_svn_config_dir, detected_svn_executable, set_default_svn_config,
    set_default_svn_executable, svn_version, with_svn_executable,
};
pub use types::{
    SvnAnnotateOptions, SvnBranchEntry, SvnBranchLayout, SvnCopySource, SvnDepth, SvnEligibleRevision,
    SvnIncomingChange, SvnInfo, SvnMergeOptions, SvnMergeResult, SvnProperty, SvnPropertyDiff, SvnRemoteEntry,
    SvnSwitchOptions, SvnUpdateOptions, SvnUpdateResult,
};

use crate::diff;
use crate::repo::DiffEntry;
use crate::text_encoding;
use crate::{
    Backend, BlameLine, BlockHistory, BlockRevision, BranchInfo, ChangeKind, ChangedFile, Commit, CommitOptions,
    ConflictSide, FileLineStats, FileStatus, LineHunk, LogDetails, LogQuery, MergeSides, MergeVersions, PendingChange,
    RevisionChange, TextEncoding, VcsKind,
};
use ide_core::ignored::IgnoredNames;
use ide_core::workflow_settings::SvnBranchConfig;
use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::Read as _;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::SystemTime;

const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SvnRev {
    Worktree,
    Base,
    Head,
    RemoteHead,
    Empty,
    Number(u64),
}

/// An open Subversion working copy.
pub struct SvnRepo {
    root: PathBuf,
    metadata_dir: PathBuf,
    execution_allowed: AtomicBool,
    executable: RwLock<Option<Arc<Path>>>,
    ignored: RwLock<IgnoredNames>,
    stale: AtomicBool,
    info_cache: Mutex<Option<(Option<SystemTime>, xml::ParsedInfo)>>,
    log_msg_cache: Mutex<HashMap<u64, String>>,
}

impl SvnRepo {
    /// Discovers the Subversion working copy containing `path`; `Ok(None)` when not under SVN.
    /// Does not spawn any subprocess.
    pub fn discover(path: &Path) -> IdeResult<Option<Self>> {
        let start = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let search_start = if start.is_file() { start.parent().unwrap_or(&start) } else { &start };
        for dir in search_start.ancestors() {
            if dir.join(".svn").join("wc.db").is_file() {
                let root = dunce::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
                return Ok(Some(Self::open_root(root)));
            }
            // Fallback for pre-1.7 working copies (per-directory `.svn/entries`).
            if dir.join(".svn").join("entries").is_file() {
                let mut topmost = dir;
                for anc in dir.ancestors().skip(1) {
                    if anc.join(".svn").join("entries").is_file() {
                        topmost = anc;
                    } else {
                        break;
                    }
                }
                let root = dunce::canonicalize(topmost).unwrap_or_else(|_| topmost.to_path_buf());
                return Ok(Some(Self::open_root(root)));
            }
        }
        Ok(None)
    }

    fn open_root(root: PathBuf) -> Self {
        let metadata_dir = root.join(".svn");
        Self {
            root,
            metadata_dir,
            execution_allowed: AtomicBool::new(false),
            executable: RwLock::new(cli::opening_svn_executable()),
            ignored: RwLock::new(IgnoredNames::default()),
            stale: AtomicBool::new(false),
            info_cache: Mutex::new(None),
            log_msg_cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn metadata_dir(&self) -> &Path {
        &self.metadata_dir
    }

    pub fn is_stale(&self) -> bool {
        self.stale.load(Ordering::Acquire)
    }

    pub fn set_execution_allowed(&self, allowed: bool) {
        self.execution_allowed.store(allowed, Ordering::Release);
    }

    pub fn set_svn_executable(&self, path: Option<&Path>) {
        let path = path.filter(|p| !p.as_os_str().is_empty()).map(Arc::from);
        *self.executable.write().unwrap_or_else(|p| p.into_inner()) = path;
    }

    pub fn set_ignored_names(&self, names: IgnoredNames) {
        *self.ignored.write().unwrap_or_else(|p| p.into_inner()) = names;
    }

    pub(crate) fn check_valid(&self) -> IdeResult<()> {
        if self.root.is_dir() && self.metadata_dir.is_dir() {
            if self.stale.swap(false, Ordering::AcqRel) {
                tracing::info!("svn working copy is valid again: {}", self.root.display());
            }
            return Ok(());
        }
        if !self.stale.swap(true, Ordering::AcqRel) {
            tracing::warn!("svn working copy is no longer valid: {}", self.root.display());
        }
        Err(IdeError::unavailable(format!("svn working copy is no longer valid: {}", self.root.display())))
    }

    fn exe_and_trust(&self) -> (Option<PathBuf>, bool) {
        let allowed = self.execution_allowed.load(Ordering::Acquire);
        let exe = self.executable.read().unwrap_or_else(|p| p.into_inner()).as_deref().map(Path::to_path_buf);
        (exe, allowed)
    }

    fn run<I, S>(&self, args: I) -> IdeResult<crate::cli::Output>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        self.check_valid()?;
        let (exe, allowed) = self.exe_and_trust();
        cli::run(&self.root, args, exe.as_deref(), allowed)
    }

    fn run_raw<I, S>(&self, args: I) -> IdeResult<crate::cli::Output>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        self.check_valid()?;
        let (exe, allowed) = self.exe_and_trust();
        cli::run_raw(&self.root, args, exe.as_deref(), allowed)
    }

    fn run_cancellable<I, S>(&self, args: I, cancel: &CancellationToken) -> IdeResult<crate::cli::Output>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        self.check_valid()?;
        let (exe, allowed) = self.exe_and_trust();
        cli::run_cancellable(&self.root, args, exe.as_deref(), allowed, cancel)
    }

    fn run_bounded<I, S>(&self, args: I, cancel: &CancellationToken, max: usize) -> IdeResult<crate::cli::Output>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        self.check_valid()?;
        let (exe, allowed) = self.exe_and_trust();
        cli::run_bounded(&self.root, args, exe.as_deref(), allowed, cancel, max)
    }

    fn run_streaming<I, S>(
        &self,
        args: I,
        cancel: &CancellationToken,
        on_output: &dyn Fn(String),
    ) -> IdeResult<Vec<String>>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        self.check_valid()?;
        let (exe, allowed) = self.exe_and_trust();
        cli::run_streaming(&self.root, args, exe.as_deref(), allowed, cancel, on_output)
    }

    fn invalidate_info_cache(&self) {
        *self.info_cache.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    fn wc_db_mtime(&self) -> Option<SystemTime> {
        std::fs::metadata(self.metadata_dir.join("wc.db"))
            .or_else(|_| std::fs::metadata(self.metadata_dir.join("entries")))
            .ok()
            .and_then(|m| m.modified().ok())
    }

    fn root_info_parsed(&self) -> IdeResult<xml::ParsedInfo> {
        let stamp = self.wc_db_mtime();
        {
            let guard = self.info_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((cached_stamp, info)) = guard.as_ref()
                && *cached_stamp == stamp
            {
                return Ok(info.clone());
            }
        }
        let target = cli::svn_target(&self.root);
        let out = self.run([std::ffi::OsStr::new("info"), std::ffi::OsStr::new("--xml"), target.as_os_str()])?;
        let parsed = xml::parse_info(&out.stdout)?;
        *self.info_cache.lock().unwrap_or_else(|e| e.into_inner()) = Some((stamp, parsed.clone()));
        Ok(parsed)
    }

    pub(crate) fn rel_path(&self, path: &Path) -> IdeResult<String> {
        let rel_buf = if path.is_absolute() {
            match path.strip_prefix(&self.root) {
                Ok(r) => r.to_path_buf(),
                Err(_) => {
                    let canon = dunce::canonicalize(path).map_err(|_| {
                        IdeError::invalid(format!("{} is outside {}", path.display(), self.root.display()))
                    })?;
                    canon
                        .strip_prefix(&self.root)
                        .map_err(|_| {
                            IdeError::invalid(format!("{} is outside {}", path.display(), self.root.display()))
                        })?
                        .to_path_buf()
                }
            }
        } else {
            path.to_path_buf()
        };
        Ok(ide_core::ipc_path::to_ipc(&rel_buf))
    }

    fn abs_path(&self, path: &Path) -> PathBuf {
        if path.is_absolute() {
            if path.starts_with(&self.root) {
                path.to_path_buf()
            } else if let Ok(canon) = dunce::canonicalize(path)
                && canon.starts_with(&self.root)
            {
                canon
            } else if let Ok(rel) = self.rel_path(path) {
                self.root.join(rel)
            } else {
                path.to_path_buf()
            }
        } else {
            self.root.join(path)
        }
    }

    /// Resolves `path` to an absolute path inside this working copy, returning an error when
    /// it escapes `self.root` (even via relative `..` segments or symlinks).
    pub(crate) fn checked_abs_path(&self, path: &Path) -> IdeResult<PathBuf> {
        let joined = if path.is_absolute() { path.to_path_buf() } else { self.root.join(path) };
        let mut norm = PathBuf::new();
        for comp in joined.components() {
            match comp {
                Component::Prefix(p) => norm.push(p.as_os_str()),
                Component::RootDir => norm.push(Component::RootDir.as_os_str()),
                Component::CurDir => {}
                Component::ParentDir => {
                    if !norm.pop() {
                        return Err(IdeError::invalid(format!(
                            "{} is outside {}",
                            path.display(),
                            self.root.display()
                        )));
                    }
                }
                Component::Normal(c) => norm.push(c),
            }
        }
        let canon_root = dunce::canonicalize(&self.root).unwrap_or_else(|_| self.root.clone());
        let resolved = if let Ok(c) = dunce::canonicalize(&norm) {
            c
        } else {
            let mut ancestor = norm.as_path();
            let mut tail: Vec<&std::ffi::OsStr> = Vec::new();
            loop {
                if let Ok(c) = dunce::canonicalize(ancestor) {
                    let mut out = c;
                    for seg in tail.into_iter().rev() {
                        out.push(seg);
                    }
                    break out;
                }
                let Some(name) = ancestor.file_name() else {
                    break norm.clone();
                };
                tail.push(name);
                let Some(parent) = ancestor.parent() else {
                    break norm.clone();
                };
                ancestor = parent;
            }
        };
        if resolved == canon_root || resolved.starts_with(&canon_root) {
            let rel = resolved.strip_prefix(&canon_root).unwrap_or(Path::new(""));
            Ok(if rel.as_os_str().is_empty() { self.root.clone() } else { self.root.join(rel) })
        } else {
            Err(IdeError::invalid(format!("{} is outside {}", path.display(), self.root.display())))
        }
    }

    /// Parses a revision string into an [`SvnRev`].
    ///
    /// Note: supports the shared Git/SVN UI shorthand `rN^` (parent revision, mapping `N <= 1`
    /// to [`SvnRev::Empty`] and `N > 1` to `N - 1`) so commit-diff callers work uniformly.
    fn parse_rev(rev: &str) -> IdeResult<SvnRev> {
        let trimmed = rev.trim();
        if trimmed.is_empty() {
            return Err(IdeError::invalid("empty Subversion revision"));
        }
        if trimmed == "WT" {
            return Ok(SvnRev::Worktree);
        }
        if trimmed == "BASE" || trimmed == ":0" {
            return Ok(SvnRev::Base);
        }
        if trimmed == "HEAD" {
            return Ok(SvnRev::Head);
        }
        if trimmed == "REMOTE_HEAD" || trimmed == "SVN_HEAD" {
            return Ok(SvnRev::RemoteHead);
        }
        if trimmed == EMPTY_TREE {
            return Ok(SvnRev::Empty);
        }
        if let Some(base) = trimmed.strip_suffix('^') {
            let num = Self::parse_rev_number(base)?;
            return Ok(if num <= 1 { SvnRev::Empty } else { SvnRev::Number(num - 1) });
        }
        Ok(SvnRev::Number(Self::parse_rev_number(trimmed)?))
    }

    fn parse_rev_number(s: &str) -> IdeResult<u64> {
        let s = s.trim();
        let digits = s.strip_prefix('r').or_else(|| s.strip_prefix('R')).unwrap_or(s);
        digits.parse::<u64>().map_err(|_| IdeError::invalid(format!("invalid Subversion revision: {s}")))
    }

    fn wc_repo_prefix(info: &xml::ParsedInfo) -> String {
        if let Some(rel) = &info.relative_url {
            let trimmed = rel.trim().trim_start_matches('^').trim_end_matches('/');
            if trimmed.is_empty() {
                "/".to_owned()
            } else if trimmed.starts_with('/') {
                trimmed.to_owned()
            } else {
                format!("/{trimmed}")
            }
        } else if let Some(rest) = info.url.strip_prefix(&info.repo_root_url) {
            let trimmed = rest.trim_end_matches('/');
            if trimmed.is_empty() { "/".to_owned() } else { trimmed.to_owned() }
        } else {
            "/".to_owned()
        }
    }

    fn repo_path_to_rel(repo_path: &str, wc_prefix: &str) -> Option<String> {
        let repo_path = repo_path.trim_end_matches('/');
        if wc_prefix == "/" {
            let rel = repo_path.trim_start_matches('/');
            return (!rel.is_empty()).then(|| rel.to_owned());
        }
        let rest = repo_path.strip_prefix(wc_prefix)?;
        let rel = rest.strip_prefix('/')?;
        (!rel.is_empty()).then(|| rel.to_owned())
    }

    fn status_entries(&self, paths: Option<&[PathBuf]>) -> IdeResult<Vec<xml::ParsedStatusEntry>> {
        let mut args: Vec<std::ffi::OsString> = vec!["status".into(), "--xml".into()];
        if let Some(paths) = paths {
            if paths.is_empty() {
                return Ok(Vec::new());
            }
            for p in paths {
                let abs = self.checked_abs_path(p)?;
                args.push(cli::svn_target(&abs));
            }
        }
        let out = self.run(&args)?;
        xml::parse_status(&out.stdout)
    }

    fn convert_status(&self, entries: Vec<xml::ParsedStatusEntry>, include_ignored: bool) -> Vec<FileStatus> {
        let ignored_names = self.ignored.read().unwrap_or_else(|e| e.into_inner()).clone();
        // Identify conflicted paths so SVN's `.mine`, `.r123`, `.prej` sidecar files
        // are not reported as untracked files.
        let mut conflicted_paths: HashSet<String> = HashSet::new();
        let mut moved_sources: HashMap<String, String> = HashMap::new();

        let normalize_entry_path = |raw: &str| -> Option<(PathBuf, String)> {
            let p = PathBuf::from(raw);
            let abs = if p.is_absolute() { p } else { self.root.join(&p) };
            let rel = self.rel_path(&abs).ok()?;
            if rel.is_empty() {
                return None;
            }
            let abs = self.root.join(&rel);
            Some((abs, rel))
        };

        for e in &entries {
            if let Some((_, rel)) = normalize_entry_path(&e.path) {
                if e.item == "conflicted" || e.props == "conflicted" || e.tree_conflicted {
                    conflicted_paths.insert(rel.clone());
                }
                if e.item == "added"
                    && let Some(from) = &e.moved_from
                    && let Some((_, from_rel)) = normalize_entry_path(from)
                {
                    moved_sources.insert(from_rel, rel);
                }
            }
        }

        let is_conflict_sidecar = |rel: &str| -> bool {
            if conflicted_paths.is_empty() {
                return false;
            }
            if let Some(base) = rel.strip_suffix(".mine").or_else(|| rel.strip_suffix(".prej")) {
                return conflicted_paths.contains(base);
            }
            if let Some((base, ext)) = rel.rsplit_once(".r")
                && !ext.is_empty()
                && ext.bytes().all(|b| b.is_ascii_digit())
            {
                return conflicted_paths.contains(base);
            }
            false
        };

        let is_ignored_name = |rel: &str| -> bool {
            Path::new(rel).components().any(|c| match c {
                Component::Normal(s) => ignored_names.is_ignored_name(&s.to_string_lossy()),
                _ => false,
            })
        };

        let mut out = Vec::new();
        for e in entries {
            let Some((abs, rel)) = normalize_entry_path(&e.path) else { continue };
            if e.item == "deleted"
                && let Some(to) = &e.moved_to
                && normalize_entry_path(to).is_some_and(|(_, to_rel)| moved_sources.get(&rel) == Some(&to_rel))
            {
                // Paired with the `added` + `moved-from` entry as one `Renamed` item.
                continue;
            }

            let kind = if e.tree_conflicted || e.item == "conflicted" || e.props == "conflicted" {
                Some(ChangeKind::Conflicted)
            } else {
                match e.item.as_str() {
                    "added" => {
                        if e.moved_from.is_some() {
                            Some(ChangeKind::Renamed)
                        } else {
                            Some(ChangeKind::Added)
                        }
                    }
                    "deleted" | "missing" => Some(ChangeKind::Deleted),
                    "modified" | "replaced" => Some(ChangeKind::Modified),
                    "unversioned" => {
                        if is_conflict_sidecar(&rel) || is_ignored_name(&rel) {
                            None
                        } else {
                            Some(ChangeKind::Untracked)
                        }
                    }
                    "ignored" => include_ignored.then_some(ChangeKind::Ignored),
                    "normal" => (e.props == "modified").then_some(ChangeKind::Modified),
                    _ => None,
                }
            };
            let Some(kind) = kind else { continue };
            if !include_ignored && kind == ChangeKind::Ignored {
                continue;
            }
            let renamed_from = if kind == ChangeKind::Renamed {
                e.moved_from.as_deref().and_then(|from| normalize_entry_path(from).map(|(_, r)| r))
            } else {
                None
            };
            let mut ipc_path = abs;
            if kind == ChangeKind::Untracked && ipc_path.is_dir() {
                ipc_path.push("");
            }
            let rel_path = if ipc_path.to_string_lossy().ends_with('/') || ipc_path.to_string_lossy().ends_with('\\') {
                format!("{rel}/")
            } else {
                rel
            };
            out.push(FileStatus {
                path: IpcPath(ipc_path),
                rel_path,
                staged: None,
                unstaged: Some(kind),
                renamed_from,
            });
        }
        out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        out
    }

    pub fn ignored_files(&self) -> IdeResult<Vec<FileStatus>> {
        let out = self.run(["status", "--xml", "--no-ignore"])?;
        let entries = xml::parse_status(&out.stdout)?;
        Ok(self.convert_status(entries, true).into_iter().filter(|f| f.unstaged == Some(ChangeKind::Ignored)).collect())
    }

    pub fn file_bytes_at(&self, path: &Path, rev: Option<&str>) -> IdeResult<Option<Vec<u8>>> {
        self.file_bytes_at_bounded(path, rev.unwrap_or("BASE"), usize::MAX)
    }

    pub fn file_bytes_at_bounded(&self, path: &Path, rev: &str, max_bytes: usize) -> IdeResult<Option<Vec<u8>>> {
        let parsed_rev = Self::parse_rev(rev)?;
        let abs = self.abs_path(path);
        match parsed_rev {
            SvnRev::Empty => Ok(None),
            SvnRev::Worktree => match std::fs::read(&abs) {
                Ok(bytes) => {
                    if bytes.len() > max_bytes {
                        return Err(IdeError::invalid(format!("{} exceeds maximum size", abs.display())));
                    }
                    Ok(Some(bytes))
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(e.into()),
            },
            SvnRev::Base | SvnRev::Head => {
                // `svn cat -r BASE` reads directly from `.svn/pristine` without contacting the server.
                let target = cli::svn_target(&abs);
                let out = self.run_raw([
                    std::ffi::OsStr::new("cat"),
                    std::ffi::OsStr::new("-r"),
                    std::ffi::OsStr::new("BASE"),
                    target.as_os_str(),
                ])?;
                if out.code == Some(0) {
                    if out.stdout.len() > max_bytes {
                        return Err(IdeError::invalid(format!("{} exceeds maximum size", abs.display())));
                    }
                    return Ok(Some(out.stdout));
                }
                let stderr = String::from_utf8_lossy(&out.stderr);
                if is_missing_at_rev(&stderr) {
                    Ok(None)
                } else {
                    Err(cli::failure(&["cat".into(), "-r".into(), "BASE".into()], &out.stderr, &out.stdout, out.code))
                }
            }
            SvnRev::RemoteHead => {
                let rel = self.rel_path(&abs)?;
                let info = self.root_info_parsed()?;
                let url = cli::svn_url_for_rel(&info.url, &rel);
                let peg = cli::svn_url_peg(&url, "HEAD");
                let out = self.run_raw(["cat", "--non-interactive", "-r", "HEAD", &peg])?;
                if out.code == Some(0) {
                    if out.stdout.len() > max_bytes {
                        return Err(IdeError::invalid(format!("{} exceeds maximum size", abs.display())));
                    }
                    return Ok(Some(out.stdout));
                }
                let stderr = String::from_utf8_lossy(&out.stderr);
                if is_missing_at_rev(&stderr) {
                    Ok(None)
                } else {
                    Err(cli::failure(
                        &["cat".into(), "-r".into(), "HEAD".into(), peg.into()],
                        &out.stderr,
                        &out.stdout,
                        out.code,
                    ))
                }
            }
            SvnRev::Number(n) => {
                let rel = self.rel_path(&abs)?;
                let info = self.root_info_parsed()?;
                let url = cli::svn_url_for_rel(&info.url, &rel);
                let rev_str = n.to_string();
                let peg = cli::svn_url_peg(&url, &rev_str);
                let out = self.run_raw(["cat", "--non-interactive", "-r", &rev_str, &peg])?;
                if out.code == Some(0) {
                    if out.stdout.len() > max_bytes {
                        return Err(IdeError::invalid(format!("{} exceeds maximum size", abs.display())));
                    }
                    return Ok(Some(out.stdout));
                }
                let stderr = String::from_utf8_lossy(&out.stderr);
                if is_missing_at_rev(&stderr) {
                    Ok(None)
                } else {
                    Err(cli::failure(
                        &["cat".into(), "-r".into(), rev_str.into(), peg.into()],
                        &out.stderr,
                        &out.stdout,
                        out.code,
                    ))
                }
            }
        }
    }

    pub fn diff_entry_at(&self, path: &Path, rev: &str) -> IdeResult<Option<DiffEntry>> {
        let Some(mode) = self.file_mode_at(path, Some(rev))? else {
            return Ok(None);
        };
        Ok(Some(DiffEntry { mode, gitlink: None }))
    }

    pub fn branch_info(&self) -> IdeResult<BranchInfo> {
        let info = self.root_info_parsed()?;
        let branch = xml::derive_branch_label(info.relative_url.as_deref(), &info.url);
        Ok(BranchInfo {
            head: branch,
            head_commit: Some(format!("r{}", info.revision)),
            upstream: Some(info.url),
            upstream_tracking: None,
            tracked_tip: None,
            ahead: 0,
            behind: 0,
            outgoing: None,
            operation: None,
            rebase: None,
        })
    }

    pub fn info(&self, path: Option<&Path>) -> IdeResult<SvnInfo> {
        let target_path = path.map(|p| self.abs_path(p)).unwrap_or_else(|| self.root.clone());
        let parsed = if target_path == self.root {
            self.root_info_parsed()?
        } else {
            let target = cli::svn_target(&target_path);
            let out = self.run([std::ffi::OsStr::new("info"), std::ffi::OsStr::new("--xml"), target.as_os_str()])?;
            xml::parse_info(&out.stdout)?
        };
        let branch = xml::derive_branch_label(parsed.relative_url.as_deref(), &parsed.url);
        let wc_format = parsed.wc_format.clone().or_else(|| detect_wc_format(&self.metadata_dir));
        Ok(SvnInfo {
            root: IpcPath(self.root.clone()),
            url: parsed.url,
            repo_root_url: parsed.repo_root_url,
            relative_url: parsed.relative_url,
            branch,
            uuid: parsed.uuid,
            kind: parsed.kind,
            depth: parsed.depth,
            schedule: parsed.schedule,
            wc_format,
            revision: parsed.revision,
            last_changed_rev: parsed.last_changed_rev,
            last_changed_author: parsed.last_changed_author,
            last_changed_time_ms: parsed.last_changed_time_ms,
            lock_owner: parsed.lock_owner,
            lock_comment: parsed.lock_comment,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update(
        &self,
        paths: Option<&[PathBuf]>,
        rev: Option<&str>,
        depth: Option<SvnDepth>,
        set_depth: bool,
        ignore_externals: bool,
        force: bool,
        cancel: &CancellationToken,
        on_output: &dyn Fn(String),
    ) -> IdeResult<SvnUpdateResult> {
        let mut args: Vec<std::ffi::OsString> =
            vec!["update".into(), "--non-interactive".into(), "--accept".into(), "postpone".into()];
        if let Some(rev) = rev.filter(|r| !r.trim().is_empty()) {
            let r = Self::parse_rev(rev)?;
            match r {
                SvnRev::Head | SvnRev::RemoteHead => args.extend(["-r".into(), "HEAD".into()]),
                SvnRev::Number(n) => args.extend(["-r".into(), n.to_string().into()]),
                SvnRev::Base => args.extend(["-r".into(), "BASE".into()]),
                SvnRev::Empty | SvnRev::Worktree => {
                    return Err(IdeError::invalid(format!("invalid update revision: {rev}")));
                }
            }
        }
        if let Some(d) = depth {
            args.extend([(if set_depth { "--set-depth" } else { "--depth" }).into(), d.as_cli_arg().into()]);
        }
        if ignore_externals {
            args.push("--ignore-externals".into());
        }
        if force {
            args.push("--force".into());
        }
        if let Some(paths) = paths.filter(|p| !p.is_empty()) {
            for p in paths {
                args.push(cli::svn_target(&self.abs_path(p)));
            }
        } else {
            args.push(cli::svn_target(&self.root));
        }
        let lines = self.run_streaming(&args, cancel, on_output)?;
        self.invalidate_info_cache();
        Ok(parse_update_output(&lines))
    }

    pub fn cleanup(
        &self,
        path: Option<&Path>,
        remove_unversioned: bool,
        remove_ignored: bool,
        include_externals: bool,
        vacuum_pristines: bool,
    ) -> IdeResult<()> {
        let mut args: Vec<std::ffi::OsString> = vec!["cleanup".into(), "--non-interactive".into()];
        if remove_unversioned {
            args.push("--remove-unversioned".into());
        }
        if remove_ignored {
            args.push("--remove-ignored".into());
        }
        if include_externals {
            args.push("--include-externals".into());
        }
        if vacuum_pristines {
            args.push("--vacuum-pristines".into());
        }
        let target = path.map(|p| self.abs_path(p)).unwrap_or_else(|| self.root.clone());
        args.push(target.into_os_string());
        self.run(&args)?;
        self.invalidate_info_cache();
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn switch(
        &self,
        url: &str,
        rev: Option<&str>,
        depth: Option<SvnDepth>,
        set_depth: bool,
        ignore_ancestry: bool,
        force: bool,
        path: Option<&Path>,
        cancel: &CancellationToken,
        on_output: &dyn Fn(String),
    ) -> IdeResult<String> {
        let url = validate_svn_url(url)?;
        let mut args: Vec<std::ffi::OsString> =
            vec!["switch".into(), "--non-interactive".into(), "--accept".into(), "postpone".into()];
        if let Some(d) = depth {
            args.extend([(if set_depth { "--set-depth" } else { "--depth" }).into(), d.as_cli_arg().into()]);
        }
        if ignore_ancestry {
            args.push("--ignore-ancestry".into());
        }
        if force {
            args.push("--force".into());
        }
        let target_url = if let Some(rev) = rev.filter(|r| !r.trim().is_empty()) {
            let rev_arg = match Self::parse_rev(rev)? {
                SvnRev::Head | SvnRev::RemoteHead => "HEAD".to_owned(),
                SvnRev::Number(n) => n.to_string(),
                _ => return Err(IdeError::invalid(format!("invalid switch revision: {rev}"))),
            };
            args.extend(["-r".into(), rev_arg.clone().into()]);
            cli::svn_url_peg(url, &rev_arg)
        } else {
            url.to_owned()
        };
        let wc_path = path.map(|p| self.abs_path(p)).unwrap_or_else(|| self.root.clone());
        args.push(target_url.into());
        args.push(wc_path.into_os_string());
        let lines = self.run_streaming(&args, cancel, on_output)?;
        self.invalidate_info_cache();
        let res = parse_update_output(&lines);
        Ok(res.revision.map(|r| format!("r{r}")).unwrap_or_default())
    }

    pub fn branch_or_tag(
        &self,
        source: SvnCopySource,
        target_url: &str,
        message: &str,
        switch_to: bool,
        cancel: &CancellationToken,
        on_output: &dyn Fn(String),
    ) -> IdeResult<String> {
        let target_url = validate_svn_url(target_url)?;
        let msg_file = cli::write_temp_message(message)?;
        let info = self.root_info_parsed()?;
        let mut args: Vec<std::ffi::OsString> = vec![
            "copy".into(),
            "--non-interactive".into(),
            "--parents".into(),
            "-F".into(),
            msg_file.path().as_os_str().to_os_string(),
            "--encoding".into(),
            "UTF-8".into(),
        ];
        let src_arg: std::ffi::OsString = match source {
            SvnCopySource::WorkingCopy => cli::svn_target(&self.root),
            SvnCopySource::Head => info.url.clone().into(),
            SvnCopySource::Revision { ref rev } => {
                let r = match Self::parse_rev(rev)? {
                    SvnRev::Head | SvnRev::RemoteHead => "HEAD".to_owned(),
                    SvnRev::Number(n) => n.to_string(),
                    _ => return Err(IdeError::invalid(format!("invalid source revision: {rev}"))),
                };
                args.extend(["-r".into(), r.clone().into()]);
                cli::svn_url_peg(&info.url, &r).into()
            }
        };
        args.push(src_arg);
        args.push(target_url.into());
        let lines = self.run_streaming(&args, cancel, on_output)?;
        let rev = lines.iter().find_map(|l| parse_committed_revision(l)).map(|r| format!("r{r}")).unwrap_or_default();
        if switch_to {
            self.switch(target_url, None, None, false, false, false, None, cancel, on_output)?;
        }
        Ok(rev)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn merge(
        &self,
        source_url: &str,
        revisions: Option<&str>,
        reintegrate: bool,
        dry_run: bool,
        record_only: bool,
        ignore_ancestry: bool,
        force: bool,
        ignore_whitespace: Option<&str>,
        target_path: Option<&Path>,
        cancel: &CancellationToken,
        on_output: &dyn Fn(String),
    ) -> IdeResult<SvnMergeResult> {
        let source_url = validate_svn_url(source_url)?;
        let mut args: Vec<std::ffi::OsString> =
            vec!["merge".into(), "--non-interactive".into(), "--accept".into(), "postpone".into()];
        if dry_run {
            args.push("--dry-run".into());
        }
        if reintegrate {
            args.push("--reintegrate".into());
        }
        if record_only {
            args.push("--record-only".into());
        }
        if ignore_ancestry {
            args.push("--ignore-ancestry".into());
        }
        if force {
            args.push("--force".into());
        }
        if let Some(ws) = ignore_whitespace.map(str::trim).filter(|s| !s.is_empty()) {
            match ws {
                "all" => args.extend(["-x".into(), "-w".into()]),
                "change" => args.extend(["-x".into(), "-b".into()]),
                "eol" => args.extend(["-x".into(), "--ignore-eol-style".into()]),
                _ => {}
            }
        }
        if let Some(revs) = revisions.map(str::trim).filter(|r| !r.is_empty()) {
            for part in revs.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                let normalized = part.strip_prefix("-c").unwrap_or(part).trim();
                args.extend(["-c".into(), normalized.into()]);
            }
        }
        let target = target_path.map(|p| self.abs_path(p)).unwrap_or_else(|| self.root.clone());
        args.push(source_url.into());
        args.push(target.into_os_string());
        let lines = self.run_streaming(&args, cancel, on_output)?;
        if !dry_run {
            self.invalidate_info_cache();
        }
        Ok(parse_merge_output(&lines, dry_run))
    }

    pub fn eligible_revisions(
        &self,
        source_url: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<SvnEligibleRevision>> {
        let source_url = validate_svn_url(source_url)?;
        let out = self.run_cancellable(
            [
                std::ffi::OsStr::new("mergeinfo"),
                std::ffi::OsStr::new("--show-revs"),
                std::ffi::OsStr::new("eligible"),
                std::ffi::OsStr::new("--non-interactive"),
                std::ffi::OsStr::new(source_url),
                self.root.as_os_str(),
            ],
            cancel,
        )?;
        let revs: Vec<u64> =
            String::from_utf8_lossy(&out.stdout).lines().filter_map(|line| Self::parse_rev_number(line).ok()).collect();
        if revs.is_empty() {
            return Ok(Vec::new());
        }
        let wanted: HashSet<u64> = revs.iter().rev().take(200).copied().collect();
        let min_rev = *wanted.iter().min().unwrap();
        let max_rev = *wanted.iter().max().unwrap();
        let range = format!("{max_rev}:{min_rev}");
        let log_out = self.run_cancellable(["log", "--xml", "--non-interactive", "-r", &range, source_url], cancel)?;
        let entries = xml::parse_log(&log_out.stdout)?;
        let mut by_rev: HashMap<u64, xml::ParsedLogEntry> =
            entries.into_iter().filter(|e| wanted.contains(&e.revision)).map(|e| (e.revision, e)).collect();
        let mut result = Vec::with_capacity(wanted.len());
        let mut sorted: Vec<u64> = wanted.into_iter().collect();
        sorted.sort_unstable_by(|a, b| b.cmp(a));
        for rev in sorted {
            if let Some(entry) = by_rev.remove(&rev) {
                result.push(SvnEligibleRevision {
                    revision: rev,
                    author: entry.author,
                    time_ms: entry.time_ms,
                    message: entry.message,
                });
            } else {
                result.push(SvnEligibleRevision {
                    revision: rev,
                    author: String::new(),
                    time_ms: 0.0,
                    message: String::new(),
                });
            }
        }
        Ok(result)
    }

    pub fn revert_revision(
        &self,
        revision: &str,
        cancel: &CancellationToken,
        on_output: &dyn Fn(String),
    ) -> IdeResult<SvnMergeResult> {
        let rev = Self::parse_rev_number(revision)?;
        let info = self.root_info_parsed()?;
        let change = format!("-{rev}");
        let args: Vec<std::ffi::OsString> = vec![
            "merge".into(),
            "--non-interactive".into(),
            "--accept".into(),
            "postpone".into(),
            "-c".into(),
            change.into(),
            info.url.into(),
            self.root.as_os_str().to_os_string(),
        ];
        let lines = self.run_streaming(&args, cancel, on_output)?;
        self.invalidate_info_cache();
        Ok(parse_merge_output(&lines, false))
    }

    pub fn relocate(&self, new_url: &str) -> IdeResult<()> {
        let new_url = validate_svn_url(new_url)?;
        self.run([
            std::ffi::OsStr::new("relocate"),
            std::ffi::OsStr::new("--non-interactive"),
            std::ffi::OsStr::new(new_url),
            self.root.as_os_str(),
        ])?;
        self.invalidate_info_cache();
        Ok(())
    }

    pub fn list_branches(&self, cancel: &CancellationToken) -> IdeResult<SvnBranchLayout> {
        self.list_branches_with_config(None, cancel)
    }

    pub fn list_branches_with_config(
        &self,
        config: Option<&SvnBranchConfig>,
        cancel: &CancellationToken,
    ) -> IdeResult<SvnBranchLayout> {
        let info = self.root_info_parsed()?;
        let root_url = info.repo_root_url.trim_end_matches('/').to_owned();
        let trunk_candidate = config
            .map(|c| c.trunk_url.trim().trim_end_matches('/').to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("{root_url}/trunk"));
        let trunk_url = self
            .run_cancellable(["info", "--xml", "--non-interactive", &trunk_candidate], cancel)
            .ok()
            .map(|_| trunk_candidate);

        let list_location = |dir_url: &str| -> Vec<SvnBranchEntry> {
            let clean_url = dir_url.trim().trim_end_matches('/');
            if clean_url.is_empty() {
                return Vec::new();
            }
            let Ok(out) = self.run_cancellable(["list", "--xml", "--non-interactive", clean_url], cancel) else {
                return Vec::new();
            };
            let Ok(entries) = xml::parse_list(&out.stdout) else {
                return Vec::new();
            };
            entries
                .into_iter()
                .filter(|e| e.kind == "dir" && !e.name.is_empty())
                .map(|e| {
                    let name = e.name.trim_end_matches('/').to_owned();
                    let url = cli::svn_url_for_rel(clean_url, &name);
                    SvnBranchEntry { name, url, revision: e.revision, author: e.author, time_ms: e.time_ms }
                })
                .collect()
        };

        let custom_locations: Vec<String> = config
            .map(|c| {
                c.branch_locations
                    .iter()
                    .map(|l| l.trim().trim_end_matches('/').to_owned())
                    .filter(|l| !l.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        let (branches, tags) = if custom_locations.is_empty() {
            (list_location(&format!("{root_url}/branches")), list_location(&format!("{root_url}/tags")))
        } else {
            let mut branches = Vec::new();
            let mut tags = Vec::new();
            for loc in &custom_locations {
                let is_tag = loc.to_ascii_lowercase().contains("tag");
                for entry in list_location(loc) {
                    if is_tag {
                        tags.push(entry);
                    } else {
                        branches.push(entry);
                    }
                }
            }
            (branches, tags)
        };
        Ok(SvnBranchLayout { repo_root_url: root_url, trunk_url, branches, tags })
    }

    pub fn incoming(&self, cancel: &CancellationToken) -> IdeResult<Vec<SvnIncomingChange>> {
        let target = cli::svn_target(&self.root);
        let out = self.run_cancellable(
            [
                std::ffi::OsStr::new("status"),
                std::ffi::OsStr::new("-u"),
                std::ffi::OsStr::new("--xml"),
                std::ffi::OsStr::new("--non-interactive"),
                target.as_os_str(),
            ],
            cancel,
        )?;
        let entries = xml::parse_status(&out.stdout)?;
        let mut out_changes = Vec::new();
        for e in entries {
            let Some(repos_item) = e.repos_item.as_deref() else { continue };
            let kind = match repos_item {
                "added" => ChangeKind::Added,
                "deleted" => ChangeKind::Deleted,
                "modified" | "replaced" => ChangeKind::Modified,
                "none" if e.repos_props.as_deref() == Some("modified") => ChangeKind::Modified,
                _ => continue,
            };
            let p = PathBuf::from(&e.path);
            let abs = if p.is_absolute() { p } else { self.root.join(&p) };
            let Ok(rel) = self.rel_path(&abs) else { continue };
            if rel.is_empty() {
                continue;
            }
            let local_kind = match e.item.as_str() {
                "added" => Some(ChangeKind::Added),
                "deleted" | "missing" => Some(ChangeKind::Deleted),
                "modified" | "replaced" => Some(ChangeKind::Modified),
                "conflicted" => Some(ChangeKind::Conflicted),
                _ if e.props == "modified" => Some(ChangeKind::Modified),
                _ => None,
            };
            out_changes.push(SvnIncomingChange {
                path: IpcPath(self.root.join(&rel)),
                rel_path: rel,
                kind,
                remote_rev: e.repos_rev,
                author: e.repos_author,
                time_ms: e.repos_time_ms,
                local_kind,
            });
        }
        out_changes.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        Ok(out_changes)
    }

    pub fn lock(&self, paths: &[PathBuf], message: Option<&str>, force: bool) -> IdeResult<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut args: Vec<std::ffi::OsString> = vec!["lock".into(), "--non-interactive".into()];
        let _msg_file = if let Some(msg) = message.filter(|m| !m.is_empty()) {
            let file = cli::write_temp_message(msg)?;
            args.extend(["-F".into(), file.path().as_os_str().to_os_string(), "--encoding".into(), "UTF-8".into()]);
            Some(file)
        } else {
            None
        };
        if force {
            args.push("--force".into());
        }
        for p in paths {
            args.push(cli::svn_target(&self.abs_path(p)));
        }
        self.run(&args)?;
        Ok(())
    }

    pub fn unlock(&self, paths: &[PathBuf], force: bool) -> IdeResult<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut args: Vec<std::ffi::OsString> = vec!["unlock".into(), "--non-interactive".into()];
        if force {
            args.push("--force".into());
        }
        for p in paths {
            args.push(cli::svn_target(&self.abs_path(p)));
        }
        self.run(&args)?;
        Ok(())
    }

    pub fn proplist(&self, path: &Path) -> IdeResult<Vec<SvnProperty>> {
        let abs = self.abs_path(path);
        let out = self.run([
            std::ffi::OsStr::new("proplist"),
            std::ffi::OsStr::new("-v"),
            std::ffi::OsStr::new("--xml"),
            cli::svn_target(&abs).as_os_str(),
        ])?;
        let mut props = xml::parse_proplist(&out.stdout)?;
        props.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(props)
    }

    pub fn proplist_diff(&self, path: &Path) -> IdeResult<Vec<SvnPropertyDiff>> {
        let working = self.proplist(path)?;
        let abs = self.abs_path(path);
        let base_out = self.run_raw([
            std::ffi::OsStr::new("proplist"),
            std::ffi::OsStr::new("-v"),
            std::ffi::OsStr::new("--xml"),
            std::ffi::OsStr::new("-r"),
            std::ffi::OsStr::new("BASE"),
            cli::svn_target(&abs).as_os_str(),
        ])?;
        let base_props = if base_out.code == Some(0) {
            xml::parse_proplist(&base_out.stdout).unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut map: BTreeMap<String, (Option<String>, Option<String>)> = BTreeMap::new();
        for p in working {
            map.entry(p.name).or_default().0 = Some(p.value);
        }
        for p in base_props {
            map.entry(p.name).or_default().1 = Some(p.value);
        }
        Ok(map.into_iter().map(|(name, (value, base_value))| SvnPropertyDiff { name, value, base_value }).collect())
    }

    pub fn propset(&self, path: &Path, name: &str, value: &str, recursive: bool) -> IdeResult<()> {
        let name = name.trim();
        if name.is_empty() || name.starts_with('-') {
            return Err(IdeError::invalid("invalid Subversion property name"));
        }
        let abs = self.abs_path(path);
        let val_file = cli::write_temp_message(value)?;
        let mut args: Vec<std::ffi::OsString> = vec!["propset".into()];
        if recursive {
            args.push("-R".into());
        }
        args.push(name.into());
        args.push("-F".into());
        args.push(val_file.path().as_os_str().to_os_string());
        args.push(cli::svn_target(&abs));
        self.run(&args)?;
        Ok(())
    }

    pub fn propdel(&self, path: &Path, name: &str, recursive: bool) -> IdeResult<()> {
        let name = name.trim();
        if name.is_empty() || name.starts_with('-') {
            return Err(IdeError::invalid("invalid Subversion property name"));
        }
        let abs = self.abs_path(path);
        let mut args: Vec<std::ffi::OsString> = vec!["propdel".into()];
        if recursive {
            args.push("-R".into());
        }
        args.push(name.into());
        args.push(cli::svn_target(&abs));
        self.run(&args)?;
        Ok(())
    }

    /// Appends `pattern` to `dir`'s `svn:ignore` property when not already listed.
    pub fn add_ignore_pattern(&self, dir: &Path, pattern: &str) -> IdeResult<()> {
        let pat = pattern.trim();
        if pat.is_empty() || pat.contains('\n') || pat.contains('\r') {
            return Err(IdeError::invalid("invalid svn:ignore pattern"));
        }
        let abs = self.abs_path(dir);
        let target = cli::svn_target(&abs);
        let current = self.run_raw([
            std::ffi::OsStr::new("propget"),
            std::ffi::OsStr::new("svn:ignore"),
            std::ffi::OsStr::new("--strict"),
            target.as_os_str(),
        ])?;
        let existing_text =
            if current.code == Some(0) { String::from_utf8_lossy(&current.stdout).into_owned() } else { String::new() };
        let mut lines: Vec<String> = existing_text.lines().map(str::to_owned).collect();
        if !lines.iter().any(|l| l == pat) {
            lines.push(pat.to_owned());
            let next = format!("{}\n", lines.join("\n"));
            self.propset(&abs, "svn:ignore", &next, false)?;
        }
        Ok(())
    }

    pub fn edit_revision_message(&self, revision: &str, message: &str) -> IdeResult<()> {
        let rev = Self::parse_rev_number(revision)?;
        let info = self.root_info_parsed()?;
        let msg_file = cli::write_temp_message(message)?;
        let rev_s = rev.to_string();
        self.run([
            std::ffi::OsStr::new("propset"),
            std::ffi::OsStr::new("--revprop"),
            std::ffi::OsStr::new("--non-interactive"),
            std::ffi::OsStr::new("-r"),
            std::ffi::OsStr::new(&rev_s),
            std::ffi::OsStr::new("svn:log"),
            std::ffi::OsStr::new("-F"),
            msg_file.path().as_os_str(),
            std::ffi::OsStr::new(&info.repo_root_url),
        ])?;
        self.log_msg_cache.lock().unwrap_or_else(|e| e.into_inner()).insert(rev, message.to_owned());
        Ok(())
    }

    pub fn get_file_at_revision(&self, path: &Path, revision: &str) -> IdeResult<()> {
        use std::io::Write as _;
        let abs = self.checked_abs_path(path)?;
        let bytes = self
            .file_bytes_at(&abs, Some(revision))?
            .ok_or_else(|| IdeError::not_found(format!("{} not found at {revision}", abs.display())))?;
        let parent = abs.parent().unwrap_or(&self.root);
        std::fs::create_dir_all(parent)?;
        let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
        tmp.write_all(&bytes)?;
        tmp.flush()?;
        tmp.persist(&abs).map_err(|e| IdeError::from(e.error))?;
        Ok(())
    }

    /// Explicitly marks conflicted Subversion paths resolved using their current working tree text.
    pub fn mark_resolved(&self, paths: &[PathBuf]) -> IdeResult<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut args: Vec<std::ffi::OsString> =
            vec!["resolve".into(), "--non-interactive".into(), "--accept".into(), "working".into()];
        for p in paths {
            let abs = self.checked_abs_path(p)?;
            args.push(cli::svn_target(&abs));
        }
        self.run(&args)?;
        self.invalidate_info_cache();
        Ok(())
    }

    /// Compares a local working-copy directory or file against `branch_url` using `svn diff --summarize`.
    pub fn compare_with_url(
        &self,
        target: &Path,
        branch_url: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<ChangedFile>> {
        let abs = self.checked_abs_path(target)?;
        let url = validate_svn_url(branch_url)?;
        let info = self.root_info_parsed()?;
        let old_arg = format!("--old={url}");
        let new_arg = format!("--new={}", cli::svn_target(&abs).to_string_lossy());
        let out =
            self.run_cancellable(["diff", "--summarize", "--xml", "--non-interactive", &old_arg, &new_arg], cancel)?;
        let items = xml::parse_diff_summarize(&out.stdout)?;
        let base = url.trim_end_matches('/');
        let repo_root = info.repo_root_url.trim_end_matches('/');
        let mut files: Vec<ChangedFile> = items
            .into_iter()
            .filter(|i| i.kind != "dir" && (i.item != "none" || i.props != "none"))
            .filter_map(|i| {
                let raw = strip_diff_item_path(&i.path, base, Some(repo_root));
                let path = percent_decode(raw);
                if path.is_empty() {
                    return None;
                }
                let kind = match i.item.as_str() {
                    "added" => ChangeKind::Added,
                    "deleted" => ChangeKind::Deleted,
                    _ => ChangeKind::Modified,
                };
                Some(ChangedFile { path, kind, old_path: None, link: None })
            })
            .collect();
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(files)
    }

    /// Adds the selected unversioned paths to their parent directories' `svn:ignore` property.
    pub fn add_to_ignore(&self, paths: &[PathBuf]) -> IdeResult<Vec<PathBuf>> {
        let mut by_parent: BTreeMap<PathBuf, Vec<String>> = BTreeMap::new();
        for p in paths {
            let abs = self.abs_path(p);
            if abs == self.root {
                return Err(IdeError::invalid("Cannot ignore a working copy root"));
            }
            let Some(parent) = abs.parent() else {
                return Err(IdeError::invalid("Cannot ignore a filesystem root"));
            };
            let Some(name) = abs.file_name().map(|n| n.to_string_lossy().into_owned()) else {
                continue;
            };
            by_parent.entry(parent.to_path_buf()).or_default().push(name);
        }
        for (parent, names) in by_parent {
            let target = cli::svn_target(&parent);
            let current = self.run_raw([
                std::ffi::OsStr::new("propget"),
                std::ffi::OsStr::new("svn:ignore"),
                std::ffi::OsStr::new("--strict"),
                target.as_os_str(),
            ])?;
            let existing_text = if current.code == Some(0) {
                String::from_utf8_lossy(&current.stdout).into_owned()
            } else {
                String::new()
            };
            let mut lines: Vec<String> = existing_text.lines().map(str::to_owned).collect();
            let mut changed = false;
            for name in names {
                if !lines.iter().any(|l| l == &name) {
                    lines.push(name);
                    changed = true;
                }
            }
            if changed {
                let next = format!("{}\n", lines.join("\n"));
                self.propset(&parent, "svn:ignore", &next, false)?;
            }
        }
        Ok(Vec::new())
    }

    pub fn merge_versions(&self, path: &Path, encoding: impl Into<TextEncoding>) -> IdeResult<MergeVersions> {
        let encoding = encoding.into();
        let abs = self.abs_path(path);
        let target = cli::svn_target(&abs);
        let out = self.run([std::ffi::OsStr::new("info"), std::ffi::OsStr::new("--xml"), target.as_os_str()])?;
        let info = xml::parse_info(&out.stdout)?;
        let conflict = info.conflict.ok_or_else(|| IdeError::invalid("file has no Subversion conflict"))?;
        let read_side = |rel_or_abs: Option<&str>| -> IdeResult<Option<Vec<u8>>> {
            let Some(p) = rel_or_abs else { return Ok(None) };
            let file_path = {
                let candidate = Path::new(p);
                if candidate.is_absolute() {
                    candidate.to_path_buf()
                } else if let Some(parent) = abs.parent() {
                    parent.join(candidate)
                } else {
                    self.root.join(candidate)
                }
            };
            match std::fs::read(file_path) {
                Ok(b) => Ok(Some(b)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(e.into()),
            }
        };
        let base_bytes = read_side(conflict.prev_base_file.as_deref())?;
        let ours_bytes = read_side(conflict.prev_wc_file.as_deref())?;
        let theirs_bytes = read_side(conflict.cur_base_file.as_deref())?;
        let branch = xml::derive_branch_label(info.relative_url.as_deref(), &info.url);
        let sides = MergeSides {
            operation: Some("update".to_owned()),
            reversed: false,
            branch,
            commit: conflict
                .cur_base_file
                .as_deref()
                .and_then(|s| s.rsplit_once(".r"))
                .map(|(_, rev)| format!("r{rev}")),
            other_branch: None,
        };
        if [&base_bytes, &ours_bytes, &theirs_bytes]
            .into_iter()
            .flatten()
            .any(|bytes| text_encoding::is_binary(bytes, encoding))
        {
            return Ok(MergeVersions { binary: true, base: None, ours: None, theirs: None, sides, merged: None });
        }
        let decode = |bytes: Option<Vec<u8>>| bytes.map(|b| text_encoding::decode(&b, encoding).into_owned());
        let base = decode(base_bytes);
        let ours = decode(ours_bytes);
        let theirs = decode(theirs_bytes);
        let merged = match (&ours, &theirs) {
            (Some(o), Some(t)) => Some(three_way_merge(o, base.as_deref().unwrap_or(""), t)),
            _ => None,
        };
        Ok(MergeVersions { binary: false, base, ours, theirs, sides, merged })
    }

    pub fn accept_conflict_side(&self, paths: &[PathBuf], side: ConflictSide) -> IdeResult<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let accept = match side {
            ConflictSide::Ours => "mine-full",
            ConflictSide::Theirs => "theirs-full",
        };
        let mut args: Vec<std::ffi::OsString> =
            vec!["resolve".into(), "--non-interactive".into(), "--accept".into(), accept.into()];
        for p in paths {
            args.push(cli::svn_target(&self.abs_path(p)));
        }
        self.run(&args)?;
        self.invalidate_info_cache();
        Ok(())
    }

    pub fn blame_with_options(
        &self,
        path: &Path,
        text: Option<&str>,
        revision: Option<&str>,
        encoding: TextEncoding,
        options: SvnAnnotateOptions,
    ) -> IdeResult<Vec<BlameLine>> {
        let abs = self.abs_path(path);
        let mut args: Vec<std::ffi::OsString> = vec!["blame".into(), "--xml".into(), "--non-interactive".into()];
        if options.use_merge_history {
            args.push("-g".into());
        }
        if options.ignore_whitespace {
            args.extend(["-x".into(), "-w".into()]);
        }
        let target: std::ffi::OsString = match revision {
            Some(rev) => match Self::parse_rev(rev)? {
                SvnRev::Worktree | SvnRev::Base => {
                    args.extend(["-r".into(), "BASE".into()]);
                    cli::svn_target(&abs)
                }
                SvnRev::Head | SvnRev::RemoteHead => {
                    let info = self.root_info_parsed()?;
                    let rel = self.rel_path(&abs)?;
                    let url = cli::svn_url_for_rel(&info.url, &rel);
                    args.extend(["-r".into(), "HEAD".into()]);
                    cli::svn_url_peg(&url, "HEAD").into()
                }
                SvnRev::Number(n) => {
                    let info = self.root_info_parsed()?;
                    let rel = self.rel_path(&abs)?;
                    let url = cli::svn_url_for_rel(&info.url, &rel);
                    let rev_s = n.to_string();
                    args.extend(["-r".into(), rev_s.clone().into()]);
                    cli::svn_url_peg(&url, &rev_s).into()
                }
                SvnRev::Empty => return Ok(Vec::new()),
            },
            None => cli::svn_target(&abs),
        };
        args.push(target);
        let out = self.run(&args)?;
        let parsed = xml::parse_blame(&out.stdout)?;
        let revs: BTreeSet<u64> = parsed.iter().filter_map(|l| l.revision).collect();
        self.populate_log_summary_cache(&revs);
        let cache = self.log_msg_cache.lock().unwrap_or_else(|e| e.into_inner());
        let mut blamed: Vec<BlameLine> = parsed
            .into_iter()
            .map(|l| {
                let commit = l.revision.map(|r| format!("r{r}")).unwrap_or_else(|| "00000000".to_owned());
                let summary = l.revision.and_then(|r| cache.get(&r).cloned()).unwrap_or_default();
                BlameLine { commit, author: l.author, time_ms: l.time_ms, summary, origin_path: None }
            })
            .collect();
        drop(cache);

        // If an unsaved or locally-modified buffer is given and differs from BASE/disk,
        // project uncommitted edits onto `blamed` so added/modified lines show as uncommitted.
        if let Some(buf) = text
            && revision.is_none()
        {
            let base_disk = self.file_at(&abs, Some("BASE"), encoding)?.unwrap_or_default();
            if diff::normalize_eol(&base_disk) != diff::normalize_eol(buf) {
                blamed = remap_blame_for_buffer(&base_disk, buf, blamed);
            }
        }
        Ok(blamed)
    }

    fn populate_log_summary_cache(&self, revs: &BTreeSet<u64>) {
        let missing: Vec<u64> = {
            let cache = self.log_msg_cache.lock().unwrap_or_else(|e| e.into_inner());
            revs.iter().copied().filter(|r| !cache.contains_key(r)).collect()
        };
        if missing.is_empty() {
            return;
        }
        let Ok(info) = self.root_info_parsed() else { return };
        let mut i = 0;
        while i < missing.len() {
            let chunk_min = missing[i];
            let mut chunk_max = chunk_min;
            let mut j = i + 1;
            while j < missing.len() && missing[j] - chunk_min < 200 {
                chunk_max = missing[j];
                j += 1;
            }
            let range = format!("{chunk_max}:{chunk_min}");
            if let Ok(out) = self.run(["log", "--xml", "--non-interactive", "-r", &range, &info.repo_root_url])
                && let Ok(entries) = xml::parse_log(&out.stdout)
            {
                let mut cache = self.log_msg_cache.lock().unwrap_or_else(|e| e.into_inner());
                for entry in entries {
                    let summary = entry.message.lines().next().unwrap_or("").trim().to_owned();
                    cache.insert(entry.revision, summary);
                }
            }
            i = j;
        }
    }

    pub fn log_details(&self, revision: &str) -> IdeResult<LogDetails> {
        let rev = Self::parse_rev_number(revision)?;
        let info = self.root_info_parsed()?;
        let rev_str = rev.to_string();
        let out = self.run(["log", "--xml", "--non-interactive", "-r", &rev_str, &info.repo_root_url])?;
        let entries = xml::parse_log(&out.stdout)?;
        let message = entries.into_iter().next().map(|e| e.message).unwrap_or_default();
        Ok(LogDetails {
            message,
            containing_branches: Vec::new(),
            signature: String::new(),
            signer: String::new(),
            key: String::new(),
            fingerprint: String::new(),
        })
    }

    pub fn log_details_batch_cancellable(
        &self,
        revisions: &[String],
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<LogDetails>> {
        let mut out = Vec::with_capacity(revisions.len());
        for rev in revisions {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            out.push(self.log_details(rev)?);
        }
        Ok(out)
    }

    pub fn log_users(&self) -> IdeResult<Vec<String>> {
        let info = self.root_info_parsed()?;
        let out = self.run(["log", "--xml", "--non-interactive", "-l", "200", &info.url])?;
        let entries = xml::parse_log(&out.stdout)?;
        let users: BTreeSet<String> = entries.into_iter().map(|e| e.author).filter(|a| !a.is_empty()).collect();
        Ok(users.into_iter().collect())
    }

    pub fn diff_numstat(&self, from: &str, to: &str, paths: &[String]) -> IdeResult<Vec<FileLineStats>> {
        let info = self.root_info_parsed()?;
        let rev_spec = format!("{}:{}", rev_cli_arg(from)?, rev_cli_arg(to)?);
        let mut out = Vec::new();
        if paths.is_empty() {
            let diff_out = self.run(["diff", "--internal-diff", "--non-interactive", "-r", &rev_spec, &info.url])?;
            out.extend(parse_unified_diff_numstat(&diff_out.stdout, None));
        } else {
            for rel in paths {
                let url = cli::svn_url_for_rel(&info.url, rel);
                let diff_out = self.run_raw(["diff", "--internal-diff", "--non-interactive", "-r", &rev_spec, &url])?;
                if diff_out.code == Some(0) {
                    out.extend(parse_unified_diff_numstat(&diff_out.stdout, Some(rel)));
                }
            }
        }
        Ok(out)
    }

    pub fn revision_children(&self, revision: &str, directory: &str) -> IdeResult<Vec<String>> {
        let info = self.root_info_parsed()?;
        let rev = rev_cli_arg(revision)?;
        let dir = directory.trim_matches('/');
        let url = if dir.is_empty() { info.url.clone() } else { cli::svn_url_for_rel(&info.url, dir) };
        let peg = cli::svn_url_peg(&url, &rev);
        let out = self.run(["list", "--xml", "--non-interactive", "-r", &rev, &peg])?;
        let entries = xml::parse_list(&out.stdout)?;
        Ok(entries
            .into_iter()
            .map(|e| {
                let mut name = e.name.trim_end_matches('/').to_owned();
                if e.kind == "dir" {
                    name.push('/');
                }
                if dir.is_empty() { name } else { format!("{dir}/{name}") }
            })
            .collect())
    }

    pub fn revision_files(&self, revision: &str) -> IdeResult<Vec<String>> {
        let info = self.root_info_parsed()?;
        let rev = rev_cli_arg(revision)?;
        let peg = cli::svn_url_peg(&info.url, &rev);
        let out = self.run(["list", "--xml", "-R", "--non-interactive", "-r", &rev, &peg])?;
        let entries = xml::parse_list(&out.stdout)?;
        Ok(entries.into_iter().filter(|e| e.kind != "dir").map(|e| e.name).collect())
    }

    pub fn create_patch(&self, paths: &[PathBuf], reverse: bool) -> IdeResult<String> {
        let mut args: Vec<std::ffi::OsString> = vec!["diff".into(), "--internal-diff".into()];
        if paths.is_empty() {
            args.push(cli::svn_target(&self.root));
        } else {
            for p in paths {
                args.push(cli::svn_target(&self.abs_path(p)));
            }
        }
        let out = self.run(&args)?;
        let patch = String::from_utf8_lossy(&out.stdout).into_owned();
        if reverse { Ok(reverse_unified_patch(&patch)) } else { Ok(patch) }
    }

    pub fn create_commits_patch(&self, commits: &[String], reverse: bool) -> IdeResult<String> {
        if commits.is_empty() {
            return Err(IdeError::invalid("no commits selected"));
        }
        let mut revs: Vec<u64> = commits.iter().map(|c| Self::parse_rev_number(c)).collect::<IdeResult<_>>()?;
        revs.sort_unstable();
        let from = revs.first().unwrap().saturating_sub(1);
        let to = *revs.last().unwrap();
        let (before, after) = if reverse { (to, from) } else { (from, to) };
        let info = self.root_info_parsed()?;
        let range = format!("{before}:{after}");
        let out = self.run(["diff", "--internal-diff", "--non-interactive", "-r", &range, &info.url])?;
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    pub fn create_revisions_patch(&self, before: &str, after: &str, paths: &[PathBuf]) -> IdeResult<String> {
        let info = self.root_info_parsed()?;
        let range = format!("{}:{}", rev_cli_arg(before)?, rev_cli_arg(after)?);
        let mut args = vec![
            "diff".to_owned(),
            "--internal-diff".to_owned(),
            "--non-interactive".to_owned(),
            "-r".to_owned(),
            range,
        ];
        if paths.is_empty() {
            args.push(info.url);
        } else {
            for p in paths {
                let rel = self.rel_path(p)?;
                args.push(cli::svn_url_for_rel(&info.url, &rel));
            }
        }
        let out = self.run(&args)?;
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// Compares `paths` against `revision` (or BASE) for Directory Compare / Compare with Revision.
    pub(crate) fn compare_paths(
        &self,
        paths: &[PathBuf],
        revision: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<(String, Vec<crate::WorkingTreeChange>)> {
        let parsed = Self::parse_rev(revision)?;
        let rev_label = match parsed {
            SvnRev::Base | SvnRev::Worktree => "BASE".to_owned(),
            SvnRev::Head | SvnRev::RemoteHead => "HEAD".to_owned(),
            SvnRev::Empty => "0".to_owned(),
            SvnRev::Number(n) => n.to_string(),
        };
        let contains = |rel: &str| {
            let abs = self.root.join(rel);
            paths.iter().any(|p| {
                let p_abs = self.abs_path(p);
                abs == p_abs || abs.starts_with(&p_abs)
            })
        };
        let diff_out = if rev_label == "BASE" {
            self.run_cancellable(["diff", "--internal-diff", "--non-interactive"], cancel)?
        } else {
            self.run_cancellable(["diff", "--internal-diff", "--non-interactive", "-r", &rev_label], cancel)?
        };
        let stats: HashMap<String, (u32, u32)> = parse_unified_diff_numstat(&diff_out.stdout, None)
            .into_iter()
            .map(|s| (s.path, (s.added, s.removed)))
            .collect();

        let status = self.status()?;
        let mut files: Vec<crate::WorkingTreeChange> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        if rev_label == "BASE" {
            for f in status {
                let rel = f.rel_path.trim_end_matches('/').to_owned();
                if !contains(&rel) {
                    continue;
                }
                let kind = f.unstaged.unwrap_or(ChangeKind::Modified);
                let (added, removed) = if kind == ChangeKind::Untracked {
                    (count_file_lines(&f.path.0), 0)
                } else {
                    stats.get(&rel).copied().unwrap_or((0, 0))
                };
                seen.insert(rel.clone());
                files.push(crate::WorkingTreeChange { path: rel, kind, old_path: f.renamed_from, added, removed });
            }
        } else {
            let sum_out =
                self.run_cancellable(["diff", "--summarize", "--xml", "--non-interactive", "-r", &rev_label], cancel)?;
            for item in xml::parse_diff_summarize(&sum_out.stdout)? {
                if item.kind == "dir" {
                    continue;
                }
                let rel = ide_core::ipc_path::to_ipc(Path::new(&item.path));
                if !contains(&rel) {
                    continue;
                }
                let kind = match item.item.as_str() {
                    "added" => ChangeKind::Added,
                    "deleted" => ChangeKind::Deleted,
                    _ => ChangeKind::Modified,
                };
                let (added, removed) = stats.get(&rel).copied().unwrap_or((0, 0));
                seen.insert(rel.clone());
                files.push(crate::WorkingTreeChange { path: rel, kind, old_path: None, added, removed });
            }
            for f in status {
                if f.unstaged == Some(ChangeKind::Untracked) {
                    let rel = f.rel_path.trim_end_matches('/').to_owned();
                    if contains(&rel) && !seen.contains(&rel) {
                        let added = count_file_lines(&f.path.0);
                        files.push(crate::WorkingTreeChange {
                            path: rel,
                            kind: ChangeKind::Untracked,
                            old_path: None,
                            added,
                            removed: 0,
                        });
                    }
                }
            }
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok((if rev_label == "BASE" { "BASE".into() } else { format!("r{rev_label}") }, files))
    }
}

impl Backend for SvnRepo {
    fn kind(&self) -> VcsKind {
        VcsKind::Svn
    }

    fn as_svn(&self) -> Option<&SvnRepo> {
        Some(self)
    }

    fn root(&self) -> &Path {
        &self.root
    }

    fn status(&self) -> IdeResult<Vec<FileStatus>> {
        let entries = self.status_entries(None)?;
        Ok(self.convert_status(entries, false))
    }

    fn status_paths(&self, paths: &[PathBuf]) -> IdeResult<Vec<FileStatus>> {
        let entries = self.status_entries(Some(paths))?;
        Ok(self.convert_status(entries, false))
    }

    fn file_at(&self, path: &Path, rev: Option<&str>, encoding: TextEncoding) -> IdeResult<Option<String>> {
        let Some(bytes) = self.file_bytes_at(path, rev)? else {
            return Ok(None);
        };
        Ok(Some(text_encoding::decode(&bytes, encoding).into_owned()))
    }

    fn file_mode_at(&self, path: &Path, rev: Option<&str>) -> IdeResult<Option<String>> {
        let abs = self.abs_path(path);
        if matches!(rev, Some("WT")) {
            let Ok(meta) = std::fs::symlink_metadata(&abs) else { return Ok(None) };
            if meta.file_type().is_symlink() {
                return Ok(Some("120000".to_owned()));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o111 != 0 {
                    return Ok(Some("100755".to_owned()));
                }
            }
            return Ok(Some("100644".to_owned()));
        }
        if self.file_bytes_at(path, rev)?.is_none() {
            return Ok(None);
        }
        Ok(Some("100644".to_owned()))
    }

    fn diff_text(&self, path: &Path, _staged: bool, encoding: TextEncoding) -> IdeResult<String> {
        let abs = self.abs_path(path);
        let target = cli::svn_target(&abs);
        let out =
            self.run_raw([std::ffi::OsStr::new("diff"), std::ffi::OsStr::new("--internal-diff"), target.as_os_str()])?;
        if out.code == Some(0) && !out.stdout.is_empty() && encoding.charset == encoding_rs::UTF_8 {
            return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
        }
        // Fallback for non-UTF-8 files or newly added / unversioned files.
        let rel = self.rel_path(&abs)?;
        let old = self.file_at(&abs, Some("BASE"), encoding)?.unwrap_or_default();
        let new = match std::fs::read(&abs) {
            Ok(bytes) => text_encoding::decode(&bytes, encoding).into_owned(),
            Err(_) => String::new(),
        };
        if old == new {
            return Ok(String::new());
        }
        Ok(build_unified_diff(&rel, &old, &new))
    }

    fn working_tree_patch(
        &self,
        path: Option<&Path>,
        against: Option<&str>,
        max_bytes: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<String> {
        let mut args: Vec<std::ffi::OsString> = vec!["diff".into(), "--internal-diff".into()];
        if let Some(rev) = against {
            args.extend(["-r".into(), rev_cli_arg(rev)?.into()]);
        }
        let target = path.map(|p| self.abs_path(p)).unwrap_or_else(|| self.root.clone());
        args.push(cli::svn_target(&target));
        let out = self.run_bounded(&args, cancel, max_bytes)?;
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    fn line_hunks(
        &self,
        path: &Path,
        current_text: &str,
        _against_index: bool,
        encoding: TextEncoding,
    ) -> IdeResult<Vec<LineHunk>> {
        let abs = self.abs_path(path);
        if let Some(base) = self.file_at(&abs, Some("BASE"), encoding)? {
            return Ok(diff::line_hunks(&base, current_text));
        }
        // Scheduled-add file has no BASE text: mark all lines as added.
        let entries = self.status_entries(Some(std::slice::from_ref(&abs)))?;
        if entries.iter().any(|e| matches!(e.item.as_str(), "added" | "replaced")) {
            return Ok(diff::all_added(current_text));
        }
        Ok(Vec::new())
    }

    fn blame(
        &self,
        path: &Path,
        text: Option<&str>,
        revision: Option<&str>,
        encoding: TextEncoding,
    ) -> IdeResult<Vec<BlameLine>> {
        self.blame_with_options(path, text, revision, encoding, SvnAnnotateOptions::default())
    }

    fn block_history(
        &self,
        path: &Path,
        text: Option<&str>,
        lines: (u32, u32),
        encoding: TextEncoding,
        cancel: &CancellationToken,
    ) -> IdeResult<BlockHistory> {
        let abs = self.abs_path(path);
        let rel = self.rel_path(&abs)?;
        let current = match text {
            Some(t) => t.to_owned(),
            None => std::fs::read(&abs).map(|b| text_encoding::decode(&b, encoding).into_owned()).unwrap_or_default(),
        };
        let base_text = self.file_at(&abs, Some("BASE"), encoding)?.unwrap_or_default();
        let head_lines = map_range_to_base(&base_text, &current, lines);
        let head_slice = slice_lines(&base_text, head_lines);
        let Some((mut cur_start, mut cur_end)) = head_lines else {
            return Ok(BlockHistory { head_lines: None, head: None, revisions: Vec::new() });
        };

        let target = cli::svn_target(&abs);
        let out = self.run_cancellable(
            [
                std::ffi::OsStr::new("log"),
                std::ffi::OsStr::new("--xml"),
                std::ffi::OsStr::new("-v"),
                std::ffi::OsStr::new("-l"),
                std::ffi::OsStr::new("50"),
                target.as_os_str(),
            ],
            cancel,
        )?;
        let entries = xml::parse_log(&out.stdout)?;
        let info = self.root_info_parsed()?;
        let wc_prefix = Self::wc_repo_prefix(&info);
        let mut current_repo_path = if wc_prefix == "/" { format!("/{rel}") } else { format!("{wc_prefix}/{rel}") };

        let mut text_cache: HashMap<(String, u64), String> = HashMap::new();
        if wc_prefix == "/" {
            text_cache.insert((format!("/{rel}"), info.revision), base_text.clone());
        } else {
            text_cache.insert((format!("{wc_prefix}/{rel}"), info.revision), base_text.clone());
        }

        let mut fetch_cached = |repo_path: &str, rev_num: u64| -> IdeResult<String> {
            let key = (repo_path.to_owned(), rev_num);
            if let Some(hit) = text_cache.get(&key) {
                return Ok(hit.clone());
            }
            let url = cli::svn_url_for_rel(&info.repo_root_url, repo_path.trim_start_matches('/'));
            let text = self.fetch_url_text(&url, &rev_num.to_string(), encoding, cancel)?.unwrap_or_default();
            text_cache.insert(key, text.clone());
            Ok(text)
        };

        let mut revisions = Vec::new();
        for entry in entries {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let after_text = fetch_cached(&current_repo_path, entry.revision)?;

            let mut prev_repo_path = current_repo_path.clone();
            let mut prev_rev = entry.revision.saturating_sub(1);
            let mut is_pure_add = false;
            if let Some(p) = entry.paths.iter().find(|p| p.path == current_repo_path) {
                if let (Some(cf_path), Some(cf_rev)) = (&p.copyfrom_path, p.copyfrom_rev) {
                    prev_repo_path = cf_path.clone();
                    prev_rev = cf_rev;
                } else if p.action == "A" {
                    is_pure_add = true;
                }
            }

            let before_text =
                if is_pure_add || prev_rev == 0 { String::new() } else { fetch_cached(&prev_repo_path, prev_rev)? };

            let hunks = diff::line_hunks(&before_text, &after_text);
            let touches = hunks.iter().any(|h| {
                let h_end = h.start + h.lines.max(1);
                h.start <= cur_end && cur_start < h_end
            });
            let mapped_before = map_range_to_base(&before_text, &after_text, (cur_start, cur_end));
            if touches {
                let after_block = slice_lines(&after_text, Some((cur_start, cur_end))).unwrap_or_default();
                let (before_block, before_line) = match mapped_before {
                    Some((bs, be)) => (slice_lines(&before_text, Some((bs, be))).unwrap_or_default(), bs),
                    None => (String::new(), cur_start),
                };
                let summary = entry.message.lines().next().unwrap_or("").trim().to_owned();
                let rel_commit = Self::repo_path_to_rel(&current_repo_path, &wc_prefix)
                    .unwrap_or_else(|| current_repo_path.trim_start_matches('/').to_owned());
                revisions.push(BlockRevision {
                    id: format!("r{}", entry.revision),
                    short_id: format!("r{}", entry.revision),
                    author: entry.author,
                    email: String::new(),
                    time_ms: entry.time_ms,
                    summary,
                    path: rel_commit,
                    before: before_block,
                    after: after_block,
                    before_line,
                    after_line: cur_start,
                });
            }
            if let Some((bs, be)) = mapped_before {
                cur_start = bs;
                cur_end = be;
            } else {
                break;
            }
            current_repo_path = prev_repo_path;
        }
        Ok(BlockHistory { head_lines, head: head_slice, revisions })
    }

    fn log(&self, query: &LogQuery, cancel: &CancellationToken) -> IdeResult<Vec<Commit>> {
        let info = self.root_info_parsed()?;
        if info.revision == 0 && query.branch.as_deref() != Some("HEAD") {
            // Fresh empty repository with no revisions yet.
            return Ok(Vec::new());
        }
        let wc_prefix = Self::wc_repo_prefix(&info);

        let mut args: Vec<std::ffi::OsString> =
            vec!["log".into(), "--xml".into(), "-v".into(), "--non-interactive".into()];

        let path_targets: Vec<PathBuf> = if let Some(p) = &query.path {
            vec![p.0.clone()]
        } else {
            query.paths.iter().map(|p| p.0.clone()).collect()
        };
        let is_single_file_history = path_targets.len() == 1 && !path_targets[0].is_dir();
        if !path_targets.is_empty() && !query.follow {
            args.push("--stop-on-copy".into());
        }

        // Revision / range selection
        if let Some(range) = query.range.as_deref().filter(|r| !r.trim().is_empty()) {
            let (from, to) = range.split_once("..").unwrap_or(("1", range));
            let r_from = rev_cli_arg(from.trim()).unwrap_or_else(|_| "1".into());
            let r_to = rev_cli_arg(to.trim()).unwrap_or_else(|_| "HEAD".into());
            args.extend(["-r".into(), format!("{r_to}:{r_from}").into()]);
        } else if let Some(branch) = query.branch.as_deref().filter(|b| !b.trim().is_empty()) {
            let trimmed = branch.trim();
            if trimmed == "HEAD" {
                args.extend(["-r".into(), "HEAD:1".into()]);
            } else if trimmed == "BASE" {
                args.extend(["-r".into(), format!("{}:1", info.revision).into()]);
            } else if let Ok(n) = Self::parse_rev_number(trimmed) {
                args.extend(["-r".into(), format!("{n}:1").into()]);
            } else {
                args.extend(["-r".into(), "HEAD:1".into()]);
            }
        } else {
            args.extend(["-r".into(), "HEAD:1".into()]);
        }

        let has_client_filter = query.author.is_some()
            || !query.authors.is_empty()
            || query.text.is_some()
            || query.speed_search.is_some()
            || query.since_ms.is_some()
            || query.until_ms.is_some();

        // Bound client-filtered scans so large repositories do not pull unbounded `-r HEAD:1` XML.
        if query.limit > 0 {
            let count = if has_client_filter {
                query.skip.saturating_add(query.limit).max(100).saturating_mul(10).clamp(500, 2000)
            } else {
                query.skip.saturating_add(query.limit).saturating_add(1)
            };
            args.extend(["-l".into(), count.to_string().into()]);
        }

        if path_targets.is_empty() {
            args.push(info.url.clone().into());
        } else if path_targets.len() == 1 {
            let abs = self.abs_path(&path_targets[0]);
            if abs.exists() {
                args.push(cli::svn_target(&abs));
            } else {
                let rel = self.rel_path(&abs)?;
                args.push(cli::svn_url_for_rel(&info.url, &rel).into());
            }
        } else {
            args.push(info.url.clone().into());
        }

        let out = self.run_cancellable(&args, cancel)?;
        let entries = xml::parse_log(&out.stdout)?;
        let stop_rev = query.stop_at.as_deref().and_then(|s| Self::parse_rev_number(s).ok());

        let single_rel = if is_single_file_history { self.rel_path(&path_targets[0]).ok() } else { None };
        let multi_rels: Vec<String> = if path_targets.len() > 1 {
            path_targets.iter().filter_map(|p| self.rel_path(p).ok()).collect()
        } else {
            Vec::new()
        };

        // Pre-compute history_path for rename-following single-file history.
        let mut tracked_repo_path = single_rel
            .as_deref()
            .map(|rel| if wc_prefix == "/" { format!("/{rel}") } else { format!("{wc_prefix}/{rel}") });

        let text_needle = query.text.as_deref().or(query.speed_search.as_deref()).filter(|s| !s.is_empty());
        let text_regex = if query.text_regex {
            text_needle.and_then(|pat| {
                let pat = if query.text_match_case { pat.to_owned() } else { format!("(?i){pat}") };
                regex_lite::Regex::new(&pat).ok()
            })
        } else {
            None
        };

        let mut filtered: Vec<(xml::ParsedLogEntry, Option<String>)> = Vec::new();
        for entry in entries {
            if entry.revision == 0 {
                continue;
            }
            if let Some(stop) = stop_rev
                && entry.revision < stop
            {
                break;
            }
            let history_path = if let Some(ref mut cur_repo_path) = tracked_repo_path {
                let shown = Self::repo_path_to_rel(cur_repo_path, &wc_prefix)
                    .unwrap_or_else(|| cur_repo_path.trim_start_matches('/').to_owned());
                if let Some(p) = entry.paths.iter().find(|p| p.path == *cur_repo_path)
                    && let Some(cf) = &p.copyfrom_path
                {
                    *cur_repo_path = cf.clone();
                }
                Some(shown)
            } else {
                None
            };

            if !multi_rels.is_empty() {
                let hits = entry.paths.iter().any(|p| {
                    Self::repo_path_to_rel(&p.path, &wc_prefix)
                        .is_some_and(|r| multi_rels.iter().any(|want| r == *want || r.starts_with(&format!("{want}/"))))
                });
                if !hits {
                    continue;
                }
            }
            if let Some(since) = query.since_ms
                && entry.time_ms < since
            {
                continue;
            }
            if let Some(until) = query.until_ms
                && entry.time_ms >= until
            {
                continue;
            }
            if !query.authors.is_empty() || query.author.is_some() {
                let needles: Vec<&str> = if !query.authors.is_empty() {
                    query.authors.iter().map(String::as_str).collect()
                } else {
                    query.author.iter().map(String::as_str).collect()
                };
                let ok = needles.iter().any(|a| {
                    if query.authors_exact {
                        entry.author == *a
                    } else {
                        entry.author.to_ascii_lowercase().contains(&a.to_ascii_lowercase())
                    }
                });
                if !ok {
                    continue;
                }
            }
            if let Some(needle) = text_needle {
                let matches = if let Some(re) = &text_regex {
                    re.is_match(&entry.message) || re.is_match(&format!("r{}", entry.revision))
                } else if query.text_match_case {
                    entry.message.contains(needle) || format!("r{}", entry.revision).contains(needle)
                } else {
                    let lower = needle.to_ascii_lowercase();
                    entry.message.to_ascii_lowercase().contains(&lower)
                        || format!("r{}", entry.revision).contains(&lower)
                };
                if !matches {
                    continue;
                }
            }
            filtered.push((entry, history_path));
        }

        let skip = query.skip as usize;
        let limit = if query.limit == 0 { usize::MAX } else { query.limit as usize };
        let slice: Vec<_> = filtered.into_iter().skip(skip).take(limit).collect();

        let mut commits = Vec::with_capacity(slice.len());
        for i in 0..slice.len() {
            let (entry, history_path) = &slice[i];
            let parents = if let Some((next, _)) = slice.get(i + 1) {
                vec![format!("r{}", next.revision)]
            } else if entry.revision > 1 && query.path.is_none() && query.paths.is_empty() && !has_client_filter {
                vec![format!("r{}", entry.revision - 1)]
            } else {
                Vec::new()
            };
            let summary = entry.message.lines().next().unwrap_or("").trim().to_owned();
            let mut refs = Vec::new();
            if entry.revision == info.revision {
                refs.push(
                    xml::derive_branch_label(info.relative_url.as_deref(), &info.url).unwrap_or_else(|| "BASE".into()),
                );
            }
            commits.push(Commit {
                id: format!("r{}", entry.revision),
                short_id: format!("r{}", entry.revision),
                parents,
                graph_parents: None,
                graph_dashed: Vec::new(),
                history_path: history_path.clone(),
                log_position: None,
                log_total: None,
                log_merge_time_ms: None,
                graph_boundary_parents: Vec::new(),
                on_current_branch: Some(true),
                author: entry.author.clone(),
                email: String::new(),
                committer: entry.author.clone(),
                committer_email: String::new(),
                time_ms: entry.time_ms,
                summary,
                message: entry.message.clone(),
                message_truncated: false,
                refs,
                commit_time_ms: entry.time_ms,
                dashed: Vec::new(),
            });
        }
        Ok(commits)
    }

    fn commit_files(&self, commit: &str) -> IdeResult<Vec<ChangedFile>> {
        let rev = Self::parse_rev_number(commit)?;
        let info = self.root_info_parsed()?;
        let wc_prefix = Self::wc_repo_prefix(&info);
        let rev_s = rev.to_string();
        let out = self.run(["log", "--xml", "-v", "-c", &rev_s, &info.repo_root_url])?;
        let entries = xml::parse_log(&out.stdout)?;
        let Some(entry) = entries.into_iter().next() else {
            return Ok(Vec::new());
        };
        let mut deleted_paths: HashSet<String> = entry
            .paths
            .iter()
            .filter(|p| p.action == "D")
            .filter_map(|p| Self::repo_path_to_rel(&p.path, &wc_prefix))
            .collect();
        let mut renames_from: HashSet<String> = HashSet::new();
        let mut files = Vec::new();
        for p in &entry.paths {
            let Some(rel) = Self::repo_path_to_rel(&p.path, &wc_prefix) else { continue };
            if p.action == "A"
                && let Some(cf) = &p.copyfrom_path
                && let Some(cf_rel) = Self::repo_path_to_rel(cf, &wc_prefix)
                && deleted_paths.contains(&cf_rel)
            {
                renames_from.insert(cf_rel.clone());
                files.push(ChangedFile { path: rel, kind: ChangeKind::Renamed, old_path: Some(cf_rel), link: None });
                continue;
            }
            if p.action == "D" {
                continue;
            }
            let kind = match p.action.as_str() {
                "A" => ChangeKind::Added,
                "R" | "M" => ChangeKind::Modified,
                _ => ChangeKind::Modified,
            };
            files.push(ChangedFile { path: rel, kind, old_path: None, link: None });
        }
        for del in deleted_paths.drain() {
            if !renames_from.contains(&del) {
                files.push(ChangedFile { path: del, kind: ChangeKind::Deleted, old_path: None, link: None });
            }
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(files)
    }

    fn commits_changes(&self, commits: &[String]) -> IdeResult<Vec<RevisionChange>> {
        if commits.is_empty() {
            return Ok(Vec::new());
        }
        let mut revs: Vec<u64> = commits.iter().map(|c| Self::parse_rev_number(c)).collect::<IdeResult<_>>()?;
        revs.sort_unstable();
        revs.dedup();

        // Group into maximal contiguous revision runs so non-contiguous selections (e.g. r2 + r5)
        // never pull intervening unselected revisions into the diff.
        let mut runs: Vec<(u64, u64)> = Vec::new();
        for rev in revs {
            if let Some((_, end)) = runs.last_mut().filter(|(_, end)| *end + 1 == rev) {
                *end = rev;
            } else {
                runs.push((rev, rev));
            }
        }

        let mut by_path: BTreeMap<String, RevisionChange> = BTreeMap::new();
        for (start, end) in runs {
            let before_rev = start.saturating_sub(1);
            let before_str = (before_rev > 0).then(|| format!("r{before_rev}"));
            let after_str = format!("r{end}");
            let changed = if start == end {
                self.commit_files(&after_str)?
            } else {
                self.diff_revisions(&format!("r{before_rev}"), &after_str)?
            };
            for c in changed {
                let mut prev = c.old_path.as_ref().and_then(|old| by_path.remove(old));
                if prev.is_none() {
                    prev = by_path.remove(&c.path);
                }
                match prev {
                    Some(mut existing) => {
                        if c.kind == ChangeKind::Deleted {
                            if existing.before.is_none() {
                                continue;
                            }
                            existing.kind = ChangeKind::Deleted;
                            existing.after = None;
                        } else {
                            existing.path = c.path.clone();
                            existing.after = Some(after_str.clone());
                            existing.link = c.link.or(existing.link);
                        }
                        by_path.insert(existing.path.clone(), existing);
                    }
                    None => {
                        by_path.insert(
                            c.path.clone(),
                            RevisionChange {
                                path: c.path,
                                kind: c.kind,
                                old_path: c.old_path,
                                before: if c.kind == ChangeKind::Added { None } else { before_str.clone() },
                                after: if c.kind == ChangeKind::Deleted { None } else { Some(after_str.clone()) },
                                link: c.link,
                            },
                        );
                    }
                }
            }
        }
        Ok(by_path.into_values().collect())
    }

    fn diff_revisions(&self, from: &str, to: &str) -> IdeResult<Vec<ChangedFile>> {
        let info = self.root_info_parsed()?;
        let from_arg = rev_cli_arg(from)?;
        let to_arg = rev_cli_arg(to)?;
        if from_arg == "0" {
            let list = self.revision_files(&to_arg)?;
            return Ok(list
                .into_iter()
                .map(|path| ChangedFile { path, kind: ChangeKind::Added, old_path: None, link: None })
                .collect());
        }
        let range = format!("{from_arg}:{to_arg}");
        let out = self.run(["diff", "--summarize", "--xml", "--non-interactive", "-r", &range, &info.url])?;
        let items = xml::parse_diff_summarize(&out.stdout)?;
        let base = info.url.trim_end_matches('/');
        let repo_root = info.repo_root_url.trim_end_matches('/');
        let mut files: Vec<ChangedFile> = items
            .into_iter()
            .filter(|i| i.kind != "dir")
            .filter_map(|i| {
                let raw = strip_diff_item_path(&i.path, base, Some(repo_root));
                let path = percent_decode(raw);
                if path.is_empty() {
                    return None;
                }
                let kind = match i.item.as_str() {
                    "added" => ChangeKind::Added,
                    "deleted" => ChangeKind::Deleted,
                    _ => ChangeKind::Modified,
                };
                Some(ChangedFile { path, kind, old_path: None, link: None })
            })
            .collect();
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(files)
    }

    fn diff_with_worktree(&self, rev: &str) -> IdeResult<Vec<ChangedFile>> {
        let cancel = CancellationToken::new();
        let (_, changes) = self.compare_paths(std::slice::from_ref(&self.root), rev, &cancel)?;
        Ok(changes
            .into_iter()
            .filter(|c| c.kind != ChangeKind::Untracked)
            .map(|c| ChangedFile { path: c.path, kind: c.kind, old_path: c.old_path, link: None })
            .collect())
    }

    fn numstat_with_worktree(&self, rev: &str) -> IdeResult<Vec<(String, u32, u32)>> {
        let cancel = CancellationToken::new();
        let (_, changes) = self.compare_paths(std::slice::from_ref(&self.root), rev, &cancel)?;
        Ok(changes
            .into_iter()
            .filter(|c| c.kind != ChangeKind::Untracked)
            .map(|c| (c.path, c.added, c.removed))
            .collect())
    }

    fn stage(&self, paths: &[PathBuf]) -> IdeResult<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let entries = self.status_entries(Some(paths))?;
        let mut to_add = Vec::new();
        let mut to_delete = Vec::new();
        for e in entries {
            let p = PathBuf::from(&e.path);
            let abs = if p.is_absolute() { p } else { self.root.join(p) };
            if e.tree_conflicted || e.item == "conflicted" || e.props == "conflicted" {
                return Err(IdeError::invalid(format!(
                    "Cannot mark conflicted path {} for addition; resolve conflicts explicitly first",
                    abs.display()
                )));
            } else if e.item == "unversioned" {
                to_add.push(abs);
            } else if e.item == "missing" {
                to_delete.push(abs);
            }
        }
        if !to_add.is_empty() {
            let mut args: Vec<std::ffi::OsString> = vec!["add".into(), "--parents".into(), "--force".into()];
            args.extend(to_add.iter().map(|p| cli::svn_target(p)));
            self.run(&args)?;
        }
        if !to_delete.is_empty() {
            let mut args: Vec<std::ffi::OsString> = vec!["delete".into(), "--force".into()];
            args.extend(to_delete.iter().map(|p| cli::svn_target(p)));
            self.run(&args)?;
        }
        Ok(())
    }

    fn unstage(&self, paths: &[PathBuf]) -> IdeResult<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let entries = self.status_entries(Some(paths))?;
        let to_revert: Vec<PathBuf> = entries
            .into_iter()
            .filter(|e| e.item == "added")
            .map(|e| {
                let p = PathBuf::from(&e.path);
                if p.is_absolute() { p } else { self.root.join(p) }
            })
            .collect();
        if !to_revert.is_empty() {
            let mut args: Vec<std::ffi::OsString> = vec!["revert".into()];
            args.extend(to_revert.iter().map(|p| cli::svn_target(p)));
            self.run(&args)?;
        }
        Ok(())
    }

    fn discard(&self, paths: &[PathBuf]) -> IdeResult<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let entries = self.status_entries(Some(paths))?;
        let mut tracked = Vec::new();
        let mut untracked = Vec::new();
        for e in entries {
            let p = PathBuf::from(&e.path);
            let abs = if p.is_absolute() { p } else { self.root.join(p) };
            if e.item == "unversioned" {
                untracked.push(abs);
            } else if e.item != "normal" || e.props == "modified" || e.tree_conflicted {
                tracked.push(abs);
            }
        }
        if !tracked.is_empty() {
            let mut args: Vec<std::ffi::OsString> = vec!["revert".into(), "-R".into()];
            args.extend(tracked.iter().map(|p| cli::svn_target(p)));
            self.run(&args)?;
        }
        for path in untracked {
            if let Ok(meta) = std::fs::symlink_metadata(&path) {
                if meta.is_dir() && !meta.file_type().is_symlink() {
                    std::fs::remove_dir_all(&path)?;
                } else {
                    std::fs::remove_file(&path)?;
                }
            }
        }
        Ok(())
    }

    fn commit(
        &self,
        message: &str,
        options: &CommitOptions,
        _encoding: &dyn Fn(&Path) -> IdeResult<TextEncoding>,
    ) -> IdeResult<String> {
        if !options.partial.is_empty() {
            return Err(IdeError::invalid("Partial hunk commit is not supported in Subversion repositories"));
        }
        if options.amend || options.amend_target.is_some() {
            return Err(IdeError::invalid("Amending commits is not supported in Subversion repositories"));
        }
        let targets = self.resolve_commit_targets(options)?;
        if targets.is_empty() {
            return Err(IdeError::invalid("No changes selected for commit"));
        }

        // Auto-add any unversioned target paths (matching Git's `stage` commit semantics)
        // and schedule missing files for deletion.
        let statuses = self.status_entries(Some(&targets))?;
        let mut to_add = Vec::new();
        let mut to_del = Vec::new();
        for e in statuses {
            let p = PathBuf::from(&e.path);
            let abs = if p.is_absolute() { p } else { self.root.join(p) };
            if e.item == "unversioned" {
                to_add.push(abs);
            } else if e.item == "missing" {
                to_del.push(abs);
            }
        }
        if !to_add.is_empty() {
            let mut add_args: Vec<std::ffi::OsString> = vec!["add".into(), "--parents".into(), "--force".into()];
            add_args.extend(to_add.iter().map(|p| cli::svn_target(p)));
            self.run(&add_args)?;
        }
        if !to_del.is_empty() {
            let mut del_args: Vec<std::ffi::OsString> = vec!["delete".into(), "--force".into()];
            del_args.extend(to_del.iter().map(|p| cli::svn_target(p)));
            self.run(&del_args)?;
        }

        let msg_file = cli::write_temp_message(message)?;
        let mut args: Vec<std::ffi::OsString> = vec![
            "commit".into(),
            "--non-interactive".into(),
            "-F".into(),
            msg_file.path().as_os_str().to_os_string(),
            "--encoding".into(),
            "UTF-8".into(),
        ];
        if options.keep_locks {
            args.push("--no-unlock".into());
        }
        let mut commit_targets: BTreeSet<PathBuf> = targets.into_iter().collect();
        let updated_status = self.status_entries(None)?;
        for e in &updated_status {
            if e.item == "deleted"
                && let Some(to) = &e.moved_to
            {
                let to_abs = {
                    let p = PathBuf::from(to);
                    if p.is_absolute() { p } else { self.root.join(p) }
                };
                if commit_targets.contains(&to_abs) {
                    let from_abs = {
                        let p = PathBuf::from(&e.path);
                        if p.is_absolute() { p } else { self.root.join(p) }
                    };
                    commit_targets.insert(from_abs);
                }
            }
        }
        // Include newly added parent directories along with their committed children.
        let added_dirs: HashSet<PathBuf> = updated_status
            .iter()
            .filter(|e| e.item == "added")
            .map(|e| {
                let p = PathBuf::from(&e.path);
                if p.is_absolute() { p } else { self.root.join(p) }
            })
            .filter(|p| p.is_dir())
            .collect();
        for dir in added_dirs {
            if commit_targets.iter().any(|t| t.starts_with(&dir)) {
                commit_targets.insert(dir);
            }
        }
        args.extend(commit_targets.iter().map(|p| p.as_os_str().to_os_string()));

        let out = self.run(&args)?;
        self.invalidate_info_cache();
        let stdout = out.stdout_str();
        let rev = stdout
            .lines()
            .find_map(parse_committed_revision)
            .ok_or_else(|| IdeError::internal("Subversion commit completed without reporting a revision number"))?;
        Ok(format!("r{rev}"))
    }

    fn pending_changes(
        &self,
        options: &CommitOptions,
        max_bytes: usize,
        encoding: &dyn Fn(&Path) -> IdeResult<TextEncoding>,
    ) -> IdeResult<Vec<PendingChange>> {
        let targets = self.resolve_commit_targets(options)?;
        if targets.is_empty() {
            return Ok(Vec::new());
        }
        let status = self.status_paths(&targets)?;
        let mut budget = max_bytes;
        let mut out = Vec::new();
        for f in status {
            let Some(kind) = f.unstaged else { continue };
            let status_label = match kind {
                ChangeKind::Added | ChangeKind::Untracked => "added",
                ChangeKind::Deleted => "deleted",
                ChangeKind::Renamed => "renamed",
                _ => "modified",
            };
            let abs = self.abs_path(&f.path.0);
            let old_path = f.renamed_from.as_deref().map(|r| self.root.join(r));
            let enc = encoding(&abs)?;
            let mut diff_text = self.diff_text(&abs, false, enc).unwrap_or_default();
            let mut truncated = false;
            if diff_text.len() > budget {
                diff_text.truncate(budget);
                truncated = true;
            }
            budget = budget.saturating_sub(diff_text.len());
            out.push(PendingChange {
                path: abs,
                old_path,
                status: status_label,
                diff: (!diff_text.is_empty()).then_some(diff_text),
                truncated,
            });
        }
        Ok(out)
    }

    fn file_moved(&self, from: &Path, to: &Path) -> IdeResult<()> {
        if !self.execution_allowed.load(Ordering::Acquire) {
            return Ok(());
        }
        let from_abs = self.abs_path(from);
        let to_abs = self.abs_path(to);
        if !from_abs.starts_with(&self.root) || !to_abs.starts_with(&self.root) || from_abs == to_abs {
            return Ok(());
        }
        if from_abs.exists() || !to_abs.exists() {
            return Ok(());
        }
        // Only run `svn move` if `from` was tracked (SVN sees it as missing `!`).
        let status = self.status_entries(Some(std::slice::from_ref(&from_abs)))?;
        if !status.iter().any(|e| e.item == "missing") {
            return Ok(());
        }
        // Temporarily move `to` back to `from`, let `svn move` perform the tracked move,
        // and restore `to` if `svn move` fails so the user's file is never lost.
        std::fs::rename(&to_abs, &from_abs)?;
        let res = self.run([
            std::ffi::OsStr::new("move"),
            std::ffi::OsStr::new("--parents"),
            std::ffi::OsStr::new("--force"),
            cli::svn_target(&from_abs).as_os_str(),
            to_abs.as_os_str(),
        ]);
        if let Err(err) = res {
            if from_abs.exists() && !to_abs.exists() {
                let _ = std::fs::rename(&from_abs, &to_abs);
            }
            return Err(err);
        }
        Ok(())
    }
}

impl SvnRepo {
    fn resolve_commit_targets(&self, options: &CommitOptions) -> IdeResult<Vec<PathBuf>> {
        let excluded: HashSet<PathBuf> = options.exclude.iter().map(|p| self.abs_path(&p.0)).collect();
        let mut targets: Vec<PathBuf> = if !options.stage.is_empty() {
            options.stage.iter().map(|p| self.abs_path(&p.0)).collect()
        } else {
            self.status()?
                .into_iter()
                .filter(|f| !matches!(f.unstaged, None | Some(ChangeKind::Untracked | ChangeKind::Ignored)))
                .map(|f| self.abs_path(&f.path.0))
                .collect()
        };
        targets.retain(|p| !excluded.contains(p));
        Ok(targets)
    }

    fn fetch_url_text(
        &self,
        url: &str,
        rev: &str,
        encoding: TextEncoding,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<String>> {
        let peg = cli::svn_url_peg(url, rev);
        self.check_valid()?;
        let (exe, allowed) = self.exe_and_trust();
        let out = cli::run_bounded(
            &self.root,
            ["cat", "--non-interactive", "-r", rev, &peg],
            exe.as_deref(),
            allowed,
            cancel,
            8 << 20,
        );
        match out {
            Ok(o) => Ok(Some(text_encoding::decode(&o.stdout, encoding).into_owned())),
            Err(e) if is_missing_at_rev(&e.message) => Ok(None),
            Err(e) => Err(e),
        }
    }
}

/// Checks out an SVN repository into `dest`, streaming output lines.
pub fn svn_checkout(
    url: &str,
    dest: &Path,
    revision: Option<&str>,
    depth: Option<SvnDepth>,
    ignore_externals: bool,
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<()> {
    let url = validate_svn_url(url)?;
    let parent = dest.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    std::fs::create_dir_all(parent)?;
    let dest = if dest.is_absolute() { dest.to_path_buf() } else { std::env::current_dir()?.join(dest) };
    let cwd = tempfile::tempdir()?;
    let mut args: Vec<std::ffi::OsString> = vec!["checkout".into(), "--non-interactive".into()];
    let url_arg = if let Some(rev) = revision.map(str::trim).filter(|r| !r.is_empty()) {
        let rev_arg = rev_cli_arg(rev)?;
        args.extend(["-r".into(), rev_arg.clone().into()]);
        cli::svn_url_peg(url, &rev_arg)
    } else {
        url.to_owned()
    };
    if let Some(d) = depth {
        args.extend(["--depth".into(), d.as_cli_arg().into()]);
    }
    if ignore_externals {
        args.push("--ignore-externals".into());
    }
    args.push(url_arg.into());
    args.push(dest.into_os_string());
    cli::run_streaming(cwd.path(), &args, None, true, cancel, on_output).map(|_| ())
}

/// Lists entries directly under a remote Subversion repository URL.
pub fn svn_list_url(url: &str, rev: Option<&str>, cancel: &CancellationToken) -> IdeResult<Vec<SvnRemoteEntry>> {
    let url = validate_svn_url(url)?;
    let cwd = std::env::temp_dir();
    let mut args: Vec<std::ffi::OsString> = vec!["list".into(), "--xml".into(), "--non-interactive".into()];
    let target_url = if let Some(r) = rev.map(str::trim).filter(|r| !r.is_empty()) {
        let rev_arg = rev_cli_arg(r)?;
        args.extend(["-r".into(), rev_arg.clone().into()]);
        cli::svn_url_peg(url, &rev_arg)
    } else {
        url.to_owned()
    };
    args.push(target_url.into());
    let out = cli::run_cancellable(&cwd, &args, None, true, cancel)?;
    let parsed = xml::parse_list(&out.stdout)?;
    let base = url.trim_end_matches('/');
    let mut entries: Vec<SvnRemoteEntry> = parsed
        .into_iter()
        .filter(|e| !e.name.is_empty())
        .map(|e| {
            let name = e.name.trim_end_matches('/').to_owned();
            let entry_url = cli::svn_url_for_rel(base, &name);
            SvnRemoteEntry {
                name,
                url: entry_url,
                kind: e.kind,
                size: e.size,
                revision: e.revision,
                author: e.author,
                time_ms: e.time_ms,
            }
        })
        .collect();
    entries.sort_by(|a, b| (a.kind != "dir").cmp(&(b.kind != "dir")).then_with(|| a.name.cmp(&b.name)));
    Ok(entries)
}

/// Fetches text contents of a remote Subversion file URL (bounded at 4 MiB).
pub fn svn_cat_url(url: &str, rev: Option<&str>, cancel: &CancellationToken) -> IdeResult<String> {
    let url = validate_svn_url(url)?;
    let cwd = std::env::temp_dir();
    let mut args: Vec<std::ffi::OsString> = vec!["cat".into(), "--non-interactive".into()];
    let target_url = if let Some(r) = rev.map(str::trim).filter(|r| !r.is_empty()) {
        let rev_arg = rev_cli_arg(r)?;
        args.extend(["-r".into(), rev_arg.clone().into()]);
        cli::svn_url_peg(url, &rev_arg)
    } else {
        url.to_owned()
    };
    args.push(target_url.into());
    let out = cli::run_bounded(&cwd, &args, None, true, cancel, 4 << 20)?;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Exports an unversioned tree from a repository URL or working copy `source` into `dest`.
pub fn svn_export(
    source: &str,
    dest: &Path,
    rev: Option<&str>,
    depth: SvnDepth,
    ignore_externals: bool,
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<()> {
    let source = source.trim();
    if source.is_empty() || source.starts_with('-') {
        return Err(IdeError::invalid("Invalid export source"));
    }
    let parent = dest.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    std::fs::create_dir_all(parent)?;
    let dest = if dest.is_absolute() { dest.to_path_buf() } else { std::env::current_dir()?.join(dest) };
    let cwd = std::env::temp_dir();
    let mut args: Vec<std::ffi::OsString> = vec!["export".into(), "--non-interactive".into(), "--force".into()];
    let is_url = source.contains("://");
    let src_arg = if let Some(r) = rev.map(str::trim).filter(|r| !r.is_empty()) {
        let rev_arg = rev_cli_arg(r)?;
        args.extend(["-r".into(), rev_arg.clone().into()]);
        if is_url { cli::svn_url_peg(source, &rev_arg).into() } else { std::ffi::OsString::from(source) }
    } else if is_url {
        std::ffi::OsString::from(source)
    } else {
        cli::svn_target(Path::new(source))
    };
    args.extend(["--depth".into(), depth.as_cli_arg().into()]);
    if ignore_externals {
        args.push("--ignore-externals".into());
    }
    args.push(src_arg);
    args.push(dest.into_os_string());
    cli::run_streaming(&cwd, &args, None, true, cancel, on_output).map(|_| ())
}

pub fn svn_remote_mkdir(url: &str, message: &str) -> IdeResult<String> {
    let url = validate_svn_url(url)?;
    let msg_file = cli::write_temp_message(if message.trim().is_empty() { "Create directory" } else { message })?;
    let cwd = std::env::temp_dir();
    let out = cli::run(
        &cwd,
        [
            std::ffi::OsStr::new("mkdir"),
            std::ffi::OsStr::new("--non-interactive"),
            std::ffi::OsStr::new("--parents"),
            std::ffi::OsStr::new("-F"),
            msg_file.path().as_os_str(),
            std::ffi::OsStr::new("--encoding"),
            std::ffi::OsStr::new("UTF-8"),
            std::ffi::OsStr::new(url),
        ],
        None,
        true,
    )?;
    Ok(out.stdout_str().lines().find_map(parse_committed_revision).map(|r| format!("r{r}")).unwrap_or_default())
}

pub fn svn_remote_delete(url: &str, message: &str) -> IdeResult<String> {
    let url = validate_svn_url(url)?;
    let msg_file = cli::write_temp_message(if message.trim().is_empty() { "Delete" } else { message })?;
    let cwd = std::env::temp_dir();
    let out = cli::run(
        &cwd,
        [
            std::ffi::OsStr::new("delete"),
            std::ffi::OsStr::new("--non-interactive"),
            std::ffi::OsStr::new("-F"),
            msg_file.path().as_os_str(),
            std::ffi::OsStr::new("--encoding"),
            std::ffi::OsStr::new("UTF-8"),
            std::ffi::OsStr::new(url),
        ],
        None,
        true,
    )?;
    Ok(out.stdout_str().lines().find_map(parse_committed_revision).map(|r| format!("r{r}")).unwrap_or_default())
}

pub fn svn_remote_copy(source_url: &str, target_url: &str, rev: Option<&str>, message: &str) -> IdeResult<String> {
    let source_url = validate_svn_url(source_url)?;
    let target_url = validate_svn_url(target_url)?;
    let msg_file = cli::write_temp_message(if message.trim().is_empty() { "Copy" } else { message })?;
    let cwd = std::env::temp_dir();
    let mut args: Vec<std::ffi::OsString> = vec![
        "copy".into(),
        "--non-interactive".into(),
        "--parents".into(),
        "-F".into(),
        msg_file.path().as_os_str().to_os_string(),
        "--encoding".into(),
        "UTF-8".into(),
    ];
    let src_arg = if let Some(r) = rev.map(str::trim).filter(|r| !r.is_empty()) {
        let rev_arg = rev_cli_arg(r)?;
        args.extend(["-r".into(), rev_arg.clone().into()]);
        cli::svn_url_peg(source_url, &rev_arg)
    } else {
        source_url.to_owned()
    };
    args.push(src_arg.into());
    args.push(target_url.into());
    let out = cli::run(&cwd, &args, None, true)?;
    Ok(out.stdout_str().lines().find_map(parse_committed_revision).map(|r| format!("r{r}")).unwrap_or_default())
}

pub fn svn_remote_log(
    url: &str,
    revision: Option<&str>,
    limit: u32,
    cancel: &CancellationToken,
) -> IdeResult<Vec<Commit>> {
    let url = validate_svn_url(url)?;
    let cwd = std::env::temp_dir();
    let lim = limit.clamp(1, 500).to_string();
    let mut args: Vec<std::ffi::OsString> =
        vec!["log".into(), "--xml".into(), "--non-interactive".into(), "-l".into(), lim.into()];
    let target_url = if let Some(r) = revision.map(str::trim).filter(|r| !r.is_empty()) {
        let rev_arg = rev_cli_arg(r)?;
        args.extend(["-r".into(), format!("{rev_arg}:1").into()]);
        cli::svn_url_peg(url, &rev_arg)
    } else {
        url.to_owned()
    };
    args.push(target_url.into());
    let out = cli::run_cancellable(&cwd, &args, None, true, cancel)?;
    let entries = xml::parse_log(&out.stdout)?;
    Ok(entries
        .into_iter()
        .filter(|e| e.revision > 0)
        .map(|e| {
            let short_id = format!("r{}", e.revision);
            let message = e.message;
            let summary = message.lines().next().unwrap_or("").to_owned();
            let parents = if e.revision > 1 { vec![format!("r{}", e.revision - 1)] } else { Vec::new() };
            Commit {
                id: short_id.clone(),
                short_id,
                parents,
                graph_parents: None,
                graph_dashed: Vec::new(),
                history_path: None,
                log_position: None,
                log_total: None,
                log_merge_time_ms: None,
                graph_boundary_parents: Vec::new(),
                on_current_branch: None,
                author: e.author.clone(),
                email: String::new(),
                committer: e.author,
                committer_email: String::new(),
                time_ms: e.time_ms,
                summary,
                message,
                message_truncated: false,
                refs: Vec::new(),
                commit_time_ms: e.time_ms,
                dashed: Vec::new(),
            }
        })
        .collect())
}

fn detect_wc_format(metadata_dir: &Path) -> Option<String> {
    let wc_db = metadata_dir.join("wc.db");
    if let Ok(mut file) = std::fs::File::open(&wc_db) {
        let mut hdr = [0u8; 64];
        if file.read_exact(&mut hdr).is_ok() && hdr.starts_with(b"SQLite format 3\0") {
            let uv = u32::from_be_bytes([hdr[60], hdr[61], hdr[62], hdr[63]]);
            return Some(match uv {
                29 => "1.7".to_owned(),
                31 => "1.8+".to_owned(),
                32.. => "1.15+".to_owned(),
                other if other > 0 => format!("format {other}"),
                _ => "wc-ng".to_owned(),
            });
        }
        return Some("1.8+".to_owned());
    }
    if let Ok(raw) = std::fs::read_to_string(metadata_dir.join("format")) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(format!("format {trimmed}"));
        }
    }
    None
}

fn validate_svn_url(url: &str) -> IdeResult<&str> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.contains(char::is_whitespace) {
        return Err(IdeError::invalid("Invalid Subversion repository URL"));
    }
    Ok(trimmed)
}

fn rev_cli_arg(rev: &str) -> IdeResult<String> {
    match SvnRepo::parse_rev(rev)? {
        SvnRev::Head | SvnRev::RemoteHead => Ok("HEAD".to_owned()),
        SvnRev::Base => Ok("BASE".to_owned()),
        SvnRev::Empty => Ok("0".to_owned()),
        SvnRev::Number(n) => Ok(n.to_string()),
        SvnRev::Worktree => Err(IdeError::invalid("WT is not a repository revision")),
    }
}

fn is_missing_at_rev(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("e160013")
        || lower.contains("e155010")
        || lower.contains("e200009")
        || lower.contains("e195012")
        || lower.contains("was not found")
        || lower.contains("does not exist")
        || lower.contains("not under version control")
        || lower.contains("has no base revision")
        || lower.contains("unable to find repository location")
}

fn parse_committed_revision(line: &str) -> Option<u64> {
    let line = line.trim();
    let rest = line.strip_prefix("Committed revision ")?;
    rest.trim_end_matches('.').parse().ok()
}

/// Strips a reference URL base (or repository root / URL scheme+authority) from an SVN diff summary item path.
fn strip_diff_item_path<'a>(item_path: &'a str, primary_base: &str, repo_root: Option<&str>) -> &'a str {
    if let Some(rest) = item_path.strip_prefix(primary_base)
        && (rest.is_empty() || rest.starts_with('/'))
    {
        return rest.trim_start_matches('/');
    }
    if let Some(root) = repo_root
        && !root.is_empty()
        && let Some(rest) = item_path.strip_prefix(root)
        && (rest.is_empty() || rest.starts_with('/'))
    {
        return rest.trim_start_matches('/');
    }
    if let Some((_, rest)) = item_path.split_once("://")
        && let Some(slash) = rest.find('/')
    {
        return rest[slash + 1..].trim_start_matches('/');
    }
    item_path
}

/// Parses an SVN columnar item action line emitted by `svn update` / `switch` / `merge`
/// (4 status columns + `' '` + non-empty path), rejecting English banners like `Updating '/wc':`.
fn parse_svn_action_line(line: &str) -> Option<(u8, u8, u8)> {
    let bytes = line.as_bytes();
    if bytes.len() <= 5 || bytes[4] != b' ' {
        return None;
    }
    let valid_col0 = matches!(bytes[0], b' ' | b'U' | b'A' | b'D' | b'G' | b'C' | b'E' | b'R');
    let valid_col1 = matches!(bytes[1], b' ' | b'U' | b'C' | b'G' | b'M');
    let valid_col2 = matches!(bytes[2], b' ' | b'B');
    let valid_col3 = matches!(bytes[3], b' ' | b'C');
    let any_status = bytes[0] != b' ' || bytes[1] != b' ' || bytes[2] != b' ' || bytes[3] != b' ';
    if valid_col0 && valid_col1 && valid_col2 && valid_col3 && any_status && !line[5..].trim().is_empty() {
        Some((bytes[0], bytes[1], bytes[3]))
    } else {
        None
    }
}

fn parse_update_output(lines: &[String]) -> SvnUpdateResult {
    let mut res = SvnUpdateResult { output: lines.to_vec(), ..Default::default() };
    for line in lines {
        let trimmed = line.trim();
        if let Some(rest) = trimmed
            .strip_prefix("Updated to revision ")
            .or_else(|| trimmed.strip_prefix("At revision "))
            .or_else(|| trimmed.strip_prefix("Checked out revision "))
        {
            if let Ok(r) = rest.trim_end_matches('.').parse::<u64>() {
                res.revision = Some(r);
            }
            continue;
        }
        if let Some((col0, col1, col3)) = parse_svn_action_line(line) {
            if col0 == b'C' || col1 == b'C' || col3 == b'C' {
                res.conflicted += 1;
                continue;
            }
            match if col0 != b' ' { col0 } else { col1 } {
                b'U' | b'R' => res.updated += 1,
                b'A' => res.added += 1,
                b'D' => res.deleted += 1,
                b'G' => res.merged += 1,
                _ => {}
            }
        }
    }
    res
}

fn parse_merge_output(lines: &[String], dry_run: bool) -> SvnMergeResult {
    let mut res = SvnMergeResult { dry_run, output: lines.to_vec(), ..Default::default() };
    for line in lines {
        if let Some((col0, col1, col3)) = parse_svn_action_line(line) {
            if col0 == b'C' || col1 == b'C' || col3 == b'C' {
                res.conflicted += 1;
                continue;
            }
            match if col0 != b' ' { col0 } else { col1 } {
                b'U' | b'G' | b'R' => res.updated += 1,
                b'A' => res.added += 1,
                b'D' => res.deleted += 1,
                _ => {}
            }
        }
    }
    res
}

fn parse_unified_diff_numstat(bytes: &[u8], fallback_path: Option<&str>) -> Vec<FileLineStats> {
    let text = String::from_utf8_lossy(bytes);
    let mut out = Vec::new();
    let mut cur_path: Option<String> = None;
    let mut added = 0u32;
    let mut removed = 0u32;
    let mut in_hunk = false;

    let flush = |out: &mut Vec<FileLineStats>, cur: &mut Option<String>, a: &mut u32, r: &mut u32| {
        if let Some(path) = cur.take() {
            out.push(FileLineStats { path, old_path: None, added: *a, removed: *r });
        }
        *a = 0;
        *r = 0;
    };

    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("Index: ") {
            flush(&mut out, &mut cur_path, &mut added, &mut removed);
            cur_path = Some(fallback_path.unwrap_or_else(|| rest.trim()).to_owned());
            in_hunk = false;
        } else if line.starts_with("@@ ") {
            in_hunk = true;
        } else if in_hunk {
            if line.starts_with('+') && !line.starts_with("+++ ") {
                added += 1;
            } else if line.starts_with('-') && !line.starts_with("--- ") {
                removed += 1;
            }
        }
    }
    flush(&mut out, &mut cur_path, &mut added, &mut removed);
    out
}

fn build_unified_diff(rel: &str, old: &str, new: &str) -> String {
    let old_n = diff::normalize_eol(old);
    let new_n = diff::normalize_eol(new);
    let old_lines: Vec<&str> = old_n.split_inclusive('\n').collect();
    let new_lines: Vec<&str> = new_n.split_inclusive('\n').collect();
    let hunks = diff::line_hunks(&old_n, &new_n);
    if hunks.is_empty() {
        return String::new();
    }
    let mut out = format!(
        "Index: {rel}\n===================================================================\n--- {rel}\t(BASE)\n+++ {rel}\t(working copy)\n"
    );
    for h in hunks {
        let old_header_start = if h.old_lines == 0 { h.old_start } else { h.old_start + 1 };
        let new_header_start = if h.lines == 0 { h.start } else { h.start + 1 };
        out.push_str(&format!("@@ -{old_header_start},{} +{new_header_start},{} @@\n", h.old_lines, h.lines));
        for line in &old_lines[h.old_start as usize..(h.old_start + h.old_lines) as usize] {
            out.push('-');
            out.push_str(line);
            if !line.ends_with('\n') {
                out.push('\n');
            }
        }
        for line in &new_lines[h.start as usize..(h.start + h.lines) as usize] {
            out.push('+');
            out.push_str(line);
            if !line.ends_with('\n') {
                out.push('\n');
            }
        }
    }
    out
}

fn reverse_unified_patch(patch: &str) -> String {
    let mut out = String::with_capacity(patch.len());
    for line in patch.split_inclusive('\n') {
        if let Some(rest) = line.strip_prefix("--- ") {
            out.push_str("+++ ");
            out.push_str(rest);
        } else if let Some(rest) = line.strip_prefix("+++ ") {
            out.push_str("--- ");
            out.push_str(rest);
        } else if line.starts_with("@@ ") && line.contains(" @@") {
            if let Some((header, tail)) = line.split_once(" @@")
                && let Some(coords) = header.strip_prefix("@@ ")
                && let Some((old_c, new_c)) = coords.split_once(' ')
                && let (Some(o), Some(n)) = (old_c.strip_prefix('-'), new_c.strip_prefix('+'))
            {
                out.push_str(&format!("@@ -{n} +{o} @@{tail}"));
            } else {
                out.push_str(line);
            }
        } else if let Some(rest) = line.strip_prefix('+') {
            out.push('-');
            out.push_str(rest);
        } else if let Some(rest) = line.strip_prefix('-') {
            out.push('+');
            out.push_str(rest);
        } else {
            out.push_str(line);
        }
    }
    out
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3])
            && let Ok(val) = u8::from_str_radix(hex, 16)
        {
            out.push(val);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn count_file_lines(path: &Path) -> u32 {
    if std::fs::metadata(path).is_ok_and(|m| m.len() <= 10 * 1024 * 1024) {
        let bytes = std::fs::read(path).unwrap_or_default();
        if bytes.contains(&0) {
            0
        } else {
            (bytes.iter().filter(|b| **b == b'\n').count()
                + usize::from(!bytes.is_empty() && bytes.last() != Some(&b'\n'))) as u32
        }
    } else {
        0
    }
}

fn slice_lines(text: &str, range: Option<(u32, u32)>) -> Option<String> {
    let (start, end) = range?;
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    if lines.is_empty() || start as usize >= lines.len() {
        return None;
    }
    let end = (end as usize).min(lines.len() - 1);
    let mut out = String::new();
    for l in &lines[start as usize..=end] {
        out.push_str(l);
        if !l.ends_with('\n') {
            out.push('\n');
        }
    }
    Some(out)
}

fn map_range_to_base(base: &str, current: &str, lines: (u32, u32)) -> Option<(u32, u32)> {
    let hunks = diff::line_hunks(base, current);
    let base_count = base.split_inclusive('\n').count() as i64;
    if base_count == 0 {
        return None;
    }
    let (cur_start, cur_end) = (i64::from(lines.0), i64::from(lines.1));
    let mut shift_start = 0i64;
    let mut shift_end = 0i64;
    for h in &hunks {
        let new_s = i64::from(h.start);
        let new_e = new_s + i64::from(h.lines);
        let delta = i64::from(h.old_lines) - i64::from(h.lines);
        if new_e <= cur_start {
            shift_start += delta;
        } else if new_s <= cur_start && h.old_lines == 0 {
            // Selection starts inside a pure addition.
            if new_e > cur_end {
                return None;
            }
            shift_start += i64::from(h.old_start) - cur_start;
        }
        if new_e <= cur_end {
            shift_end += delta;
        }
    }
    let bs = (cur_start + shift_start).clamp(0, base_count - 1) as u32;
    let be = (cur_end + shift_end).clamp(i64::from(bs), base_count - 1) as u32;
    Some((bs, be))
}

fn remap_blame_for_buffer(base_text: &str, buffer_text: &str, base_blame: Vec<BlameLine>) -> Vec<BlameLine> {
    let norm = diff::normalize_eol(buffer_text);
    let total_lines = norm.split_inclusive('\n').count();
    if total_lines == 0 {
        return Vec::new();
    }
    let uncommitted = || BlameLine {
        commit: "00000000".to_owned(),
        author: "Not Committed Yet".to_owned(),
        time_ms: 0.0,
        summary: String::new(),
        origin_path: None,
    };
    let hunks = diff::line_hunks(base_text, buffer_text);
    let mut out = Vec::with_capacity(total_lines);
    let mut base_idx = 0usize;
    let mut cur_idx = 0usize;
    for h in hunks {
        while cur_idx < h.start as usize && cur_idx < total_lines {
            out.push(base_blame.get(base_idx).cloned().unwrap_or_else(uncommitted));
            base_idx += 1;
            cur_idx += 1;
        }
        for _ in 0..h.lines {
            if cur_idx < total_lines {
                out.push(uncommitted());
                cur_idx += 1;
            }
        }
        base_idx += h.old_lines as usize;
    }
    while cur_idx < total_lines {
        out.push(base_blame.get(base_idx).cloned().unwrap_or_else(uncommitted));
        base_idx += 1;
        cur_idx += 1;
    }
    out
}

/// Pure-Rust three-way line merge producing diff3 conflict markers (`<<<<<<< yours` /
/// `||||||| base` / `=======` / `>>>>>>> theirs`) compatible with `conflicts.ts`.
fn three_way_merge(ours: &str, base: &str, theirs: &str) -> String {
    let base_n = diff::normalize_eol(base);
    let ours_n = diff::normalize_eol(ours);
    let theirs_n = diff::normalize_eol(theirs);
    let base_lines: Vec<&str> = base_n.split_inclusive('\n').collect();
    let ours_lines: Vec<&str> = ours_n.split_inclusive('\n').collect();
    let theirs_lines: Vec<&str> = theirs_n.split_inclusive('\n').collect();

    let h_ours = diff::line_hunks(&base_n, &ours_n);
    let h_theirs = diff::line_hunks(&base_n, &theirs_n);

    // Collect merged base-interval events, combining overlapping hunks into conflicts.
    #[derive(Clone)]
    struct Edit {
        base_start: usize,
        base_end: usize,
        new_start: usize,
        new_end: usize,
        is_ours: bool,
    }
    let mut edits: Vec<Edit> = Vec::with_capacity(h_ours.len() + h_theirs.len());
    for h in h_ours {
        edits.push(Edit {
            base_start: h.old_start as usize,
            base_end: (h.old_start + h.old_lines) as usize,
            new_start: h.start as usize,
            new_end: (h.start + h.lines) as usize,
            is_ours: true,
        });
    }
    for h in h_theirs {
        edits.push(Edit {
            base_start: h.old_start as usize,
            base_end: (h.old_start + h.old_lines) as usize,
            new_start: h.start as usize,
            new_end: (h.start + h.lines) as usize,
            is_ours: false,
        });
    }
    edits.sort_by_key(|e| (e.base_start, e.base_end));

    let push_line = |out: &mut String, l: &str| {
        out.push_str(l);
        if !l.ends_with('\n') {
            out.push('\n');
        }
    };

    let mut out = String::new();
    let mut base_pos = 0usize;
    let mut idx = 0usize;
    while idx < edits.len() {
        let group_start = edits[idx].base_start;
        let mut group_end = edits[idx].base_end;
        let mut group = vec![edits[idx].clone()];
        idx += 1;
        while idx < edits.len()
            && (edits[idx].base_start < group_end
                || (edits[idx].base_start == group_end && edits[idx].base_start == group_start))
        {
            group_end = group_end.max(edits[idx].base_end);
            group.push(edits[idx].clone());
            idx += 1;
        }
        // Emit unchanged base lines before group
        for l in &base_lines[base_pos..group_start] {
            out.push_str(l);
        }
        let ours_only = group.iter().all(|e| e.is_ours);
        let theirs_only = group.iter().all(|e| !e.is_ours);
        if ours_only {
            for e in &group {
                for l in &ours_lines[e.new_start..e.new_end] {
                    out.push_str(l);
                }
            }
        } else if theirs_only {
            for e in &group {
                for l in &theirs_lines[e.new_start..e.new_end] {
                    out.push_str(l);
                }
            }
        } else {
            // Reconstruct ours and theirs text across [group_start..group_end]
            let reconstruct = |is_ours: bool, side_lines: &[&str]| -> String {
                let mut s = String::new();
                let mut bp = group_start;
                for e in group.iter().filter(|e| e.is_ours == is_ours) {
                    for l in &base_lines[bp..e.base_start] {
                        push_line(&mut s, l);
                    }
                    for l in &side_lines[e.new_start..e.new_end] {
                        push_line(&mut s, l);
                    }
                    bp = e.base_end;
                }
                for l in &base_lines[bp..group_end] {
                    push_line(&mut s, l);
                }
                s
            };
            let o_text = reconstruct(true, &ours_lines);
            let t_text = reconstruct(false, &theirs_lines);
            if o_text == t_text {
                out.push_str(&o_text);
            } else {
                let mut b_text = String::new();
                for l in &base_lines[group_start..group_end] {
                    push_line(&mut b_text, l);
                }
                out.push_str("<<<<<<< yours\n");
                out.push_str(&o_text);
                out.push_str("||||||| base\n");
                out.push_str(&b_text);
                out.push_str("=======\n");
                out.push_str(&t_text);
                out.push_str(">>>>>>> theirs\n");
            }
        }
        base_pos = group_end;
    }
    for l in &base_lines[base_pos..] {
        out.push_str(l);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn blame_line(rev: u64) -> BlameLine {
        BlameLine {
            commit: format!("r{rev}"),
            author: "alice".into(),
            time_ms: 1_000.0,
            summary: format!("commit {rev}"),
            origin_path: None,
        }
    }

    #[test]
    fn parse_update_output_ignores_banners_and_counts_columns() {
        let lines = vec![
            "Updating '/tmp/wc':".into(),
            "Fetching external item into '/tmp/wc/ext':".into(),
            "Updated external to revision 4.".into(),
            "U    src/a.txt".into(),
            "UU   src/b.txt".into(),
            "   C src/c.txt".into(),
            "A    src/added.txt".into(),
            "D    src/deleted.txt".into(),
            "G    src/merged.txt".into(),
            "Updated to revision 5.".into(),
            "Summary of conflicts:".into(),
            "  Text conflicts: 1".into(),
        ];
        let res = parse_update_output(&lines);
        assert_eq!(res.revision, Some(5));
        assert_eq!(res.updated, 2);
        assert_eq!(res.added, 1);
        assert_eq!(res.deleted, 1);
        assert_eq!(res.merged, 1);
        assert_eq!(res.conflicted, 1);
    }

    #[test]
    fn parse_merge_output_ignores_headers() {
        let lines = vec![
            "--- Merging r2 through r4 into '.':".into(),
            "U    a.txt".into(),
            "G    b.txt".into(),
            "C    c.txt".into(),
            "--- Recording mergeinfo for merge of r2 through r4 into '.':".into(),
            " U   .".into(),
        ];
        let res = parse_merge_output(&lines, false);
        assert_eq!(res.updated, 3);
        assert_eq!(res.added, 0);
        assert_eq!(res.deleted, 0);
        assert_eq!(res.conflicted, 1);
    }

    #[test]
    fn strip_diff_item_path_handles_cross_branch_urls() {
        assert_eq!(
            strip_diff_item_path(
                "https://svn.example.com/repo/trunk/dir/a.txt",
                "https://svn.example.com/repo/trunk",
                None
            ),
            "dir/a.txt"
        );
        assert_eq!(
            strip_diff_item_path(
                "https://svn.example.com/repo/branches/feat/dir/a.txt",
                "https://svn.example.com/repo/trunk",
                Some("https://svn.example.com/repo"),
            ),
            "branches/feat/dir/a.txt"
        );
        assert_eq!(
            strip_diff_item_path(
                "https://other.example.com/x/y/z.txt",
                "https://svn.example.com/repo/trunk",
                Some("https://svn.example.com/repo"),
            ),
            "x/y/z.txt"
        );
    }

    #[test]
    fn remap_blame_for_buffer_tracks_edits_and_insertions() {
        let base = "one\ntwo\nthree\n";
        let current = "one\ninserted\ntwo_edited\nthree\n";
        let base_blame = vec![blame_line(1), blame_line(2), blame_line(3)];
        let remapped = remap_blame_for_buffer(base, current, base_blame);
        assert_eq!(remapped.len(), 4);
        assert_eq!(remapped[0].commit, "r1");
        assert_eq!(remapped[1].commit, "00000000");
        assert_eq!(remapped[2].commit, "00000000");
        assert_eq!(remapped[3].commit, "r3");
    }

    #[test]
    fn three_way_merge_handles_clean_and_conflicting_edits() {
        let base = "alpha\nbeta\ngamma\ndelta\n";
        let ours_clean = "alpha_ours\nbeta\ngamma\ndelta\n";
        let theirs_clean = "alpha\nbeta\ngamma\ndelta_theirs\n";
        assert_eq!(three_way_merge(ours_clean, base, theirs_clean), "alpha_ours\nbeta\ngamma\ndelta_theirs\n");

        let ours_conflict = "alpha\nbeta_ours\ngamma\ndelta\n";
        let theirs_conflict = "alpha\nbeta_theirs\ngamma\ndelta\n";
        let merged = three_way_merge(ours_conflict, base, theirs_conflict);
        assert!(
            merged.contains("<<<<<<< yours\nbeta_ours\n||||||| base\nbeta\n=======\nbeta_theirs\n>>>>>>> theirs\n")
        );
    }
}
