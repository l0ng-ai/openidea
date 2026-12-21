//! Writing literal ignore rules and finding staged additions covered by a saved .gitignore.
use crate::{Repo, cli};
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum IgnoreDestination {
    Gitignore,
    LocalExclude,
}

struct IgnoreRule {
    pattern: String,
    relative: PathBuf,
    directory: bool,
}

impl Repo {
    /// Regular files staged as additions, unchanged on disk, whose winning ignore rule
    /// comes from this worktree's `ignore_file`. Never refreshes the index on disk.
    pub fn ignored_additions(&self, ignore_file: &Path) -> IdeResult<Vec<PathBuf>> {
        let _scope = self.execution_scope();
        if self.operation()?.is_some() {
            return Ok(Vec::new());
        }
        if !ignore_file.starts_with(self.root())
            || !ignore_file.ends_with(".gitignore")
            || ignore_file.components().any(|part| part == Component::ParentDir)
        {
            return Err(IdeError::invalid("Expected a .gitignore in this repository"));
        }
        no_symlinks(ignore_file)?;
        if !ignore_file.is_file() || Self::discover(ignore_file)?.is_none_or(|repo| repo.root() != self.root()) {
            return Err(IdeError::invalid("Expected a .gitignore in this repository"));
        }
        let source = self.given_rel_path(ignore_file)?;
        let overrides = cli::filter_overrides(self.root(), &ide_core::CancellationToken::new())?;
        let mut args: Vec<&str> = overrides.iter().map(String::as_str).collect();
        args.extend([
            "--no-optional-locks",
            "status",
            "--porcelain=v2",
            "-z",
            "--untracked-files=no",
            "--renames",
            "--ignore-submodules=all",
        ]);
        let status = cli::run(self.root(), &args, None)?;
        let mut input = Vec::new();
        let mut records = status.stdout.split(|b| *b == 0);
        while let Some(record) = records.next() {
            if record.starts_with(b"2 ") {
                records.next(); // The source name of a rename is a separate NUL-delimited field.
                continue;
            }
            // Type 1, index added, worktree clean, ordinary file mode (including executable).
            if record.starts_with(b"1 A. N... 000000 100")
                && let Some(path) = record.splitn(9, |b| *b == b' ').nth(8)
            {
                input.extend_from_slice(b"./"); // check-ignore rejects --literal-pathspecs.
                input.extend_from_slice(path);
                input.push(0);
            }
        }
        if input.is_empty() {
            return Ok(Vec::new());
        }
        let args = ["check-ignore", "--no-index", "--verbose", "-z", "--stdin"];
        let output = cli::run_raw(self.root(), &args, Some(&input))?;
        match output.code {
            Some(0) => {}
            Some(1) => return Ok(Vec::new()),
            _ => return Err(cli::failure(&args, &output.stderr, &output.stdout, output.code)),
        }
        // Verbose output includes negations. Keep only positive rules from the edited file.
        let mut fields = output.stdout.split(|b| *b == 0);
        let mut paths = Vec::new();
        while let (Some(file), Some(_), Some(pattern), Some(path)) =
            (fields.next(), fields.next(), fields.next(), fields.next())
        {
            if file == source.as_bytes()
                && !pattern.starts_with(b"!")
                && let Some(rel) = path.strip_prefix(b"./").and_then(|p| std::str::from_utf8(p).ok())
            {
                let path = self.abs_path(rel);
                if fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file() && !is_link(&meta)) {
                    paths.push(path);
                }
            }
        }
        Ok(paths)
    }

    /// Revalidate the user's selection after confirmation. Only remove the exact additions
    /// from the index, without expanding case-only renames or touching the working files.
    pub fn unstage_ignored_additions(&self, ignore_file: &Path, confirmed: &[PathBuf]) -> IdeResult<()> {
        let _scope = self.execution_scope();
        if confirmed.is_empty() {
            return Ok(());
        }
        // Hold the index lock across the second check and the write. Otherwise a concurrent
        // commit can turn an addition into a tracked file while Git waits for the lock.
        let index = self.gix()?.index_path();
        let lock = gix::lock::File::acquire_to_update_resource(&index, gix::lock::acquire::Fail::Immediately, None, 0)
            .map_err(crate::repo::gx)?;
        let confirmed: HashSet<_> = confirmed.iter().collect();
        let paths = self
            .ignored_additions(ignore_file)?
            .into_iter()
            .filter(|path| confirmed.contains(path))
            .map(|path| self.literal_rel_path(&path))
            .collect::<IdeResult<Vec<_>>>()?;
        if paths.is_empty() {
            return Ok(());
        }
        let scratch = cli::TempIndex::new(self);
        fs::copy(&index, scratch.path())?;
        let args = ["--literal-pathspecs", "rm", "--cached", "-q", "--"];
        cli::run_paths_env(self.root(), &args, &paths, None, &scratch.env())?;
        crate::staged_text::publish_index(lock, &index, &scratch)
    }
}

/// Validate the whole selection before writing. Each destination is replaced atomically;
/// a failure in a later repository may leave earlier destinations updated (safe to retry).
/// Never modifies the index or a selected file.
pub fn add_to_ignore(paths: &[PathBuf], destination: IgnoreDestination) -> IdeResult<Vec<PathBuf>> {
    let mut edits: BTreeMap<PathBuf, Vec<IgnoreRule>> = BTreeMap::new();
    let mut verify = Vec::new();
    for path in paths {
        // Validate before filesystem access: APFS cannot even stat invalid UTF-8 names.
        path.to_str().ok_or_else(|| IdeError::invalid("Path is not UTF-8"))?;
        if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
            return Err(IdeError::invalid("Select an absolute path without '..'"));
        }
        let meta = fs::symlink_metadata(path)?;
        // A symlink or junction is one entry to Git: ignore its name, not its target,
        // and never trail it with '/' (which matches directories only).
        let link = is_link(&meta);
        if !link && !meta.is_file() && !meta.is_dir() {
            return Err(IdeError::invalid("Only regular files and directories can be ignored"));
        }
        let directory = !link && meta.is_dir();
        // A selected nested repository directory is an entry of its enclosing repository.
        let start = path.parent().ok_or_else(|| IdeError::invalid("Cannot ignore a filesystem root"))?;
        let repo = Repo::discover(start)?.ok_or_else(|| IdeError::invalid("Selection is not in a Git repository"))?;
        let rel =
            path.strip_prefix(repo.root()).map_err(|_| IdeError::invalid("Selection is outside its repository"))?;
        let rel = repo.git_spelling(rel);
        let literal = pattern(&rel, directory)?;
        if rel.components().any(|c| c.as_os_str() == ".git") {
            return Err(IdeError::invalid("Git administration files cannot be ignored"));
        }
        let rel_str = rel.to_str().ok_or_else(|| IdeError::invalid("Path is not UTF-8"))?;
        let tracked = cli::run(repo.root(), &["--literal-pathspecs", "ls-files", "-z", "--", rel_str], None)?;
        if !tracked.stdout.is_empty() {
            return Err(IdeError::invalid(format!(
                "{} contains tracked files. Ignore rules only affect unversioned files; no files were untracked.",
                path.display()
            )));
        }
        // check-ignore rejects --literal-pathspecs; a ./ prefix prevents pathspec
        // magic in valid filenames such as :(top)private from being interpreted.
        let literal_query = format!("./{rel_str}");
        let ignored = cli::run_raw(repo.root(), &["check-ignore", "-q", "--", &literal_query], None)?;
        match ignored.code {
            // Already ignored: unchanged, and nothing needs to be written or opened.
            Some(0) => continue,
            Some(1) => {}
            _ => return Err(IdeError::invalid(ignored.stdout_str() + &String::from_utf8_lossy(&ignored.stderr))),
        }
        // Only paths that are about to be written are held to the stricter rule: a
        // symlinked ancestor can put the rule or the ignore file in another repository.
        no_symlinked_ancestors(path)?;
        verify.push((repo.root().to_path_buf(), rel_str.to_owned()));
        let (file, rule, base) = match destination {
            IgnoreDestination::LocalExclude => {
                let output = cli::run(
                    repo.root(),
                    &["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"],
                    None,
                )?;
                // Strip only Git's output terminator; spaces are valid in the path.
                let raw = output.stdout_str();
                let file = crate::repo::absolute(Path::new(
                    raw.strip_suffix("\r\n").or_else(|| raw.strip_suffix('\n')).unwrap_or(&raw),
                ))?;
                let common = crate::repo::absolute(repo.gix()?.common_dir())?;
                if file != common.join("info/exclude") {
                    return Err(IdeError::invalid("Git returned an unexpected exclude path"));
                }
                (file, literal, repo.root())
            }
            IgnoreDestination::Gitignore => {
                let base = start
                    .ancestors()
                    .take_while(|p| p.starts_with(repo.root()))
                    .find(|p| p.join(".gitignore").symlink_metadata().is_ok())
                    .unwrap_or(repo.root());
                (
                    base.join(".gitignore"),
                    pattern(&repo.git_spelling(path.strip_prefix(base).unwrap()), directory)?,
                    base,
                )
            }
        };
        no_symlinks(file.parent().unwrap())?;
        validate_file(&file)?;
        edits.entry(file).or_default().push(IgnoreRule {
            pattern: rule,
            relative: repo.git_spelling(path.strip_prefix(base).unwrap()).into_owned(),
            directory,
        });
    }
    let mut changed = Vec::new();
    for (file, rules) in edits {
        append(&file, &rules).map_err(|e| {
            IdeError::new(
                e.kind,
                format!(
                    "Could not update {}: {}. Earlier destinations may have succeeded; refresh and retry.",
                    file.display(),
                    e.message
                ),
            )
        })?;
        changed.push(file);
    }
    for (root, rel) in verify {
        if cli::run_raw(&root, &["check-ignore", "-q", "--", &format!("./{rel}")], None)?.code != Some(0) {
            return Err(IdeError::invalid(format!(
                "Rule saved, but {rel} is still visible to Git. A higher-priority .gitignore rule may override it; edit that file and retry."
            )));
        }
    }
    Ok(changed)
}

fn pattern(path: &Path, directory: bool) -> IdeResult<String> {
    let mut rule = String::from("/");
    for (i, part) in path.components().enumerate() {
        let Component::Normal(part) = part else { return Err(IdeError::invalid("Unsafe ignore path")) };
        let part = part.to_str().ok_or_else(|| IdeError::invalid("Path is not UTF-8"))?;
        if part.contains(['\n', '\r', '\0']) {
            return Err(IdeError::invalid(
                "Paths containing a newline or NUL cannot be represented safely in an ignore file",
            ));
        }
        if i > 0 {
            rule.push('/');
        }
        for ch in part.chars() {
            if matches!(ch, '\\' | '*' | '?' | '[' | ']' | '#' | '!' | ' ') {
                rule.push('\\');
            }
            rule.push(ch);
        }
    }
    if rule == "/" {
        return Err(IdeError::invalid("Cannot ignore a repository root"));
    }
    if directory {
        rule.push('/');
    }
    Ok(rule)
}

/// A symlink, or a Windows reparse point such as a junction, is a single entry for Git.
pub(crate) fn is_link(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions and mount points are reparse points that `file_type` may report as directories.
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// The selected entry itself may be a link (its name is all that gets ignored);
/// an ancestor may not: the rule would describe a path Git does not see.
fn no_symlinked_ancestors(path: &Path) -> IdeResult<()> {
    for part in path.ancestors().skip(1) {
        match fs::symlink_metadata(part) {
            Ok(m) if m.file_type().is_symlink() => {
                return Err(IdeError::invalid(format!("Refusing symlink path: {}", part.display())));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

/// Refuse symlinked ancestors too: writing through them could affect another repository.
fn no_symlinks(path: &Path) -> IdeResult<()> {
    for part in path.ancestors() {
        match fs::symlink_metadata(part) {
            Ok(m) if m.file_type().is_symlink() => {
                return Err(IdeError::invalid(format!("Refusing symlink path: {}", part.display())));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

fn validate_file(file: &Path) -> IdeResult<()> {
    match fs::symlink_metadata(file) {
        Ok(m) if !m.is_file() || m.file_type().is_symlink() => {
            Err(IdeError::invalid("Ignore destination must be a regular file, not a symlink"))
        }
        Ok(m) if m.permissions().readonly() => {
            Err(IdeError::invalid(format!("{} is read-only; make it writable and retry", file.display())))
        }
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

#[derive(PartialEq, Eq)]
struct Snapshot {
    bytes: Vec<u8>,
    modified: Option<std::time::SystemTime>,
    permissions: fs::Permissions,
}

fn snapshot(file: &Path) -> IdeResult<Option<Snapshot>> {
    validate_file(file)?;
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Open the reparse point itself rather than following a last-component link.
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    match options.open(file) {
        Ok(mut handle) => {
            let metadata = handle.metadata()?;
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                return Err(IdeError::invalid("Ignore destination must be a regular file"));
            }
            let mut bytes = Vec::new();
            handle.read_to_end(&mut bytes)?;
            Ok(Some(Snapshot { bytes, modified: metadata.modified().ok(), permissions: metadata.permissions() }))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// `sync_all` failures that mean "this filesystem cannot fsync at all", not that
/// the data was lost: ENOTTY (`os error 25`, virtio-fs on macOS VMs answering
/// F_FULLFSYNC/fsync with "Inappropriate ioctl for device") and EINVAL (some
/// network filesystems). Mirrors `sync_error_is_tolerable` in ide-vfs atomic
/// writes; other errors keep failing the update.
fn sync_error_is_tolerable(e: &std::io::Error) -> bool {
    if e.kind() == std::io::ErrorKind::InvalidInput {
        return true;
    }
    // EINVAL is already covered by InvalidInput; ENOTTY has no ErrorKind of its own.
    #[cfg(unix)]
    return e.raw_os_error() == Some(25);
    #[cfg(not(unix))]
    false
}

fn append(file: &Path, rules: &[IgnoreRule]) -> IdeResult<()> {
    no_symlinks(file.parent().unwrap())?;
    fs::create_dir_all(file.parent().unwrap())?;
    // Conventional sibling lock: create_new never follows a preexisting symlink.
    let lock_path = file.with_file_name(format!("{}.lock", file.file_name().unwrap().to_string_lossy()));
    let lock = fs::OpenOptions::new().write(true).create_new(true).open(&lock_path);
    // Keep lock cleanup scoped to successfully acquired locks only.
    let _lock = Lock {
        file: lock.map_err(|_| {
            IdeError::invalid(format!("{} is locked or not writable; close other writers and retry", file.display()))
        })?,
        path: lock_path,
    };
    let before = snapshot(file)?;
    let bytes = before.as_ref().map(|s| s.bytes.as_slice()).unwrap_or_default();
    let text =
        std::str::from_utf8(bytes).map_err(|_| IdeError::invalid("Ignore file is not UTF-8; edit it manually"))?;
    if text.contains('\0') {
        return Err(IdeError::invalid("Ignore file contains NUL; edit it manually"));
    }
    let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
    // Identical text earlier in the file may have been overridden by a later
    // negation. Deduplicate only rules that this file still applies to the path.
    let mut builder = ignore::gitignore::GitignoreBuilder::new("");
    for (index, line) in text.lines().enumerate() {
        let line = if index == 0 { line.trim_start_matches('\u{feff}') } else { line };
        if let Err(error) = builder.add_line(None, line) {
            tracing::debug!("{}: {error}", file.display());
        }
    }
    let existing = builder.build().map_err(|e| IdeError::invalid(format!("Cannot parse ignore rules: {e}")))?;
    let mut requested = HashSet::new();
    let mut updated = bytes.to_vec();
    for rule in rules {
        if !requested.insert(rule.pattern.as_str())
            || existing.matched_path_or_any_parents(&rule.relative, rule.directory).is_ignore()
        {
            continue;
        }
        if !updated.is_empty() && !updated.ends_with(b"\n") {
            updated.extend_from_slice(newline.as_bytes());
        }
        updated.extend_from_slice(rule.pattern.as_bytes());
        updated.extend_from_slice(newline.as_bytes());
    }
    if updated == bytes {
        return Ok(());
    }
    let mut temp = tempfile::NamedTempFile::new_in(file.parent().unwrap())?;
    let permissions = match fs::metadata(file) {
        Ok(meta) => meta.permissions(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => _lock.file.metadata()?.permissions(),
        Err(e) => return Err(e.into()),
    };
    temp.as_file().set_permissions(permissions)?;
    temp.write_all(&updated)?;
    if let Err(e) = temp.as_file().sync_all() {
        // Filesystems without fsync (virtio-fs on macOS VMs, some network mounts):
        // the write itself already went through, so keep the updated ignore file
        // instead of failing the whole update.
        if sync_error_is_tolerable(&e) {
            tracing::debug!("fsync unsupported for {}: {e}; continuing", file.display());
        } else {
            return Err(e.into());
        }
    }
    replace_if_unchanged(file, before, temp)
}

fn replace_if_unchanged(file: &Path, before: Option<Snapshot>, temp: tempfile::NamedTempFile) -> IdeResult<()> {
    no_symlinks(file.parent().unwrap())?;
    if snapshot(file)? != before {
        return Err(IdeError::invalid("Ignore file changed while preparing the update; retry"));
    }
    temp.persist(file).map_err(|e| IdeError::from(e.error))?;
    Ok(())
}

struct Lock {
    file: fs::File,
    path: PathBuf,
}
impl Drop for Lock {
    fn drop(&mut self) {
        let _ = &self.file;
        let _ = fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn concurrent_writer_is_detected_without_overwriting_it() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let file = root.join(".gitignore");
        fs::write(&file, "before\n").unwrap();
        let before = snapshot(&file).unwrap();
        let mut temp = tempfile::NamedTempFile::new_in(&root).unwrap();
        temp.write_all(b"before\n/new\n").unwrap();
        fs::write(&file, "external writer\n").unwrap();
        assert!(replace_if_unchanged(&file, before, temp).unwrap_err().message.contains("changed"));
        assert_eq!(fs::read_to_string(file).unwrap(), "external writer\n");
    }

    #[test]
    fn sync_errors_without_fsync_support_are_tolerable() {
        // Some network filesystems report EINVAL for fsync.
        assert!(sync_error_is_tolerable(&std::io::Error::new(std::io::ErrorKind::InvalidInput, "EINVAL")));
        #[cfg(unix)]
        {
            // virtio-fs on macOS VMs answers fsync with "Inappropriate ioctl for device".
            assert!(sync_error_is_tolerable(&std::io::Error::from_raw_os_error(25)));
            assert!(sync_error_is_tolerable(&std::io::Error::from_raw_os_error(22)));
        }
        // Real write failures still fail the update.
        assert!(!sync_error_is_tolerable(&std::io::Error::from_raw_os_error(28)));
        assert!(!sync_error_is_tolerable(&std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied")));
    }
}
