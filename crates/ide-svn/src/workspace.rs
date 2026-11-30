//! A Subversion working copy on disk and the reads every feature shares:
//! status entries, repository paths, file content at a revision.

use crate::cli::{LOCAL, REMOTE, Svn, SvnContext, args, is_absent, pegged, target};
use crate::xml::{self, StatusEntry};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_vcs::TextEncoding;
use parking_lot::RwLock;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Paths given to one command; more are sent in batches to stay below argument limits.
pub(crate) const BATCH: usize = 200;

/// Where a working copy points in its repository (`svn info`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Repository {
    /// URL of the working-copy root: `https://host/svn/project/trunk`.
    pub url: String,
    /// URL of the repository root: `https://host/svn/project`.
    pub root_url: String,
    pub uuid: String,
    /// The working-copy root inside the repository: `/trunk`.
    pub path: String,
    /// The revision of the working-copy root.
    pub revision: Option<u64>,
}

/// Where a repository path sits in the standard `trunk` / `branches` / `tags` layout.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Layout {
    /// The project folder holding `trunk`, `branches` and `tags`: `/project`, or empty at the repository root.
    pub base: String,
    /// `trunk`, `branches/x` or `tags/x`.
    pub line: String,
    /// The rest of the path below that line (a working copy of a subfolder): `/src`, or empty.
    pub rest: String,
}

impl Layout {
    /// The layout of `path`, by its first `trunk`, `branches/<x>` or `tags/<x>`.
    pub fn of(path: &str) -> Option<Layout> {
        let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
        let join = |parts: &[&str]| parts.iter().map(|p| format!("/{p}")).collect::<String>();
        for (i, part) in parts.iter().enumerate() {
            let width = match *part {
                "trunk" => 1,
                "branches" | "tags" if i + 1 < parts.len() => 2,
                _ => continue,
            };
            return Some(Layout {
                base: join(&parts[..i]),
                line: parts[i..i + width].join("/"),
                rest: join(&parts[i + width..]),
            });
        }
        None
    }
}

/// A revision as svn takes it, from the IDE's revision strings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Rev {
    /// The working file on disk (`WT`).
    Working,
    /// The pristine copy the working file is compared with (`None`, `HEAD`, `:0`, `BASE`).
    Base,
    /// Anything else svn understands: `5`, `{2026-01-01}`, `PREV`.
    Other(String),
}

impl Rev {
    /// `None`, `HEAD` and `:0` are what the Git-shaped callers pass for "the
    /// committed version": the base here (svn's own `HEAD` is the newest
    /// revision on the server). `5^` is the revision before 5, `r5` is 5.
    pub fn parse(rev: Option<&str>) -> Self {
        let rev = rev.map(str::trim).unwrap_or_default();
        match rev {
            "" | "HEAD" | ":0" | "BASE" => Rev::Base,
            "WT" => Rev::Working,
            _ => {
                if let Some(n) = rev.strip_suffix('^').and_then(|n| n.trim_start_matches('r').parse::<u64>().ok()) {
                    return Rev::Other(n.saturating_sub(1).to_string());
                }
                match rev.strip_prefix('r').filter(|n| n.parse::<u64>().is_ok()) {
                    Some(n) => Rev::Other(n.to_owned()),
                    None => Rev::Other(rev.to_owned()),
                }
            }
        }
    }

    pub fn arg(&self) -> &str {
        match self {
            Rev::Working => "WORKING",
            Rev::Base => "BASE",
            Rev::Other(rev) => rev,
        }
    }
}

/// A working copy. Every command runs in its root, so `~/.subversion` (or the
/// configured directory) and cached logins apply as they do in a terminal.
#[derive(Debug)]
pub struct WorkingCopy {
    root: PathBuf,
    pub(crate) svn: Svn,
    repository: RwLock<Repository>,
}

impl WorkingCopy {
    /// The working copy `path` lies in: the nearest folder above it holding
    /// `.svn`, confirmed by `svn info`. `Ok(None)` when there is none; an error
    /// when there is one but `svn` is missing, too old, or cannot read its format.
    /// Its commands run with `ctx`, the project's settings and prompt handler.
    /// Runs `svn info` and nothing that changes the working copy.
    pub fn discover(path: &Path, ctx: Arc<SvnContext>) -> IdeResult<Option<Self>> {
        let start = if path.is_file() { path.parent().unwrap_or(path) } else { path };
        let start = dunce::canonicalize(start).unwrap_or_else(|_| start.to_path_buf());
        let Some(dir) = start.ancestors().find(|d| d.join(".svn").is_dir()) else { return Ok(None) };
        let svn = Svn::new(ctx, dir)?;
        let info = match svn.run(&[args(["info", "--xml"]), vec![target(dir)]].concat(), LOCAL, None) {
            Ok(out) => xml::info(&out)?,
            Err(e) if is_absent(&e) => return Ok(None),
            Err(e) => return Err(e),
        };
        let Some(info) = info.into_iter().next() else { return Ok(None) };
        let root = info.wc_root.as_deref().map(PathBuf::from).unwrap_or_else(|| dir.to_path_buf());
        let root = dunce::canonicalize(&root).unwrap_or(root);
        let svn = Svn { cwd: root.clone(), ..svn };
        let wc = Self { root, svn, repository: RwLock::new(repository(&info)) };
        if wc.root != dir {
            wc.refresh()?;
        }
        Ok(Some(wc))
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The settings and prompt handler its commands run with.
    pub fn context(&self) -> &Arc<SvnContext> {
        &self.svn.ctx
    }

    pub fn repository(&self) -> Repository {
        self.repository.read().clone()
    }

    /// Reads the repository location again, after a switch, relocate or update.
    pub fn refresh(&self) -> IdeResult<()> {
        let out = self.run(&[args(["info", "--xml"]), vec![target(&self.root)]].concat())?;
        if let Some(info) = xml::info(&out)?.first() {
            *self.repository.write() = repository(info);
        }
        Ok(())
    }

    pub(crate) fn run(&self, args: &[OsString]) -> IdeResult<Vec<u8>> {
        self.svn.run(args, LOCAL, None)
    }

    /// A command that may contact the server.
    pub(crate) fn remote(&self, args: &[OsString], cancel: Option<&CancellationToken>) -> IdeResult<Vec<u8>> {
        self.svn.run(args, REMOTE, cancel)
    }

    /// `command flags… paths…`, once per batch of paths.
    pub(crate) fn each_batch(&self, head: &[&str], paths: &[PathBuf]) -> IdeResult<Vec<Vec<u8>>> {
        paths
            .chunks(BATCH)
            .map(|chunk| self.run(&[args(head), chunk.iter().map(|p| target(p)).collect()].concat()))
            .collect()
    }

    pub fn rel(&self, path: &Path) -> String {
        path.strip_prefix(&self.root).unwrap_or(path).to_string_lossy().replace('\\', "/")
    }

    pub(crate) fn abs(&self, rel: &str) -> PathBuf {
        let path = Path::new(rel);
        if path.is_absolute() { path.to_path_buf() } else { self.root.join(path) }
    }

    pub(crate) fn inside(&self, paths: &[PathBuf]) -> Vec<PathBuf> {
        paths.iter().filter(|p| p.starts_with(&self.root)).cloned().collect()
    }

    /// `svn status` of `paths` (absolute; empty = the whole working copy), with
    /// every path made absolute. Externals are left out: they are working copies of their own.
    pub fn entries(&self, paths: &[PathBuf]) -> IdeResult<Vec<StatusEntry>> {
        let head = ["status", "--xml", "--ignore-externals"];
        let outputs = if paths.is_empty() {
            self.each_batch(&head, std::slice::from_ref(&self.root))?
        } else {
            self.each_batch(&head, paths)?
        };
        let mut entries = Vec::new();
        for out in outputs {
            entries.extend(xml::status(&out)?);
        }
        let abs = |p: &str| normalize(&self.abs(p)).to_string_lossy().into_owned();
        for entry in &mut entries {
            entry.path = abs(&entry.path);
            entry.moved_from = entry.moved_from.as_deref().map(abs);
            entry.moved_to = entry.moved_to.as_deref().map(abs);
        }
        entries.retain(|e| e.item != "external");
        entries.sort_by(|a, b| a.path.cmp(&b.path));
        entries.dedup_by(|a, b| a.path == b.path);
        Ok(entries)
    }

    /// [`entries`](Self::entries) of `paths` inside the working copy; none for none.
    pub(crate) fn entries_of(&self, paths: &[PathBuf]) -> IdeResult<Vec<StatusEntry>> {
        let inside = self.inside(paths);
        if inside.is_empty() { Ok(Vec::new()) } else { self.entries(&inside) }
    }

    /// The bytes of `path` at `rev`; `None` when absent there (not versioned,
    /// added and not committed yet, not in that revision).
    pub fn file_bytes_at(&self, path: &Path, rev: Option<&str>) -> IdeResult<Option<Vec<u8>>> {
        self.bytes_at(path, &Rev::parse(rev))
    }

    pub(crate) fn bytes_at(&self, path: &Path, rev: &Rev) -> IdeResult<Option<Vec<u8>>> {
        let result = match rev {
            Rev::Working => return Ok(std::fs::read(path).ok()),
            // The pristine copy; for a copy or a move, that of its source.
            Rev::Base => self.run(&[args(["cat", "-r", "BASE"]), vec![target(path)]].concat()),
            Rev::Other(rev) => self.pegged_at(&["cat"], path, rev, None),
        };
        match result {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if is_absent(&e) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// `command -r rev path`, which follows the file back through renames from
    /// its base; for a revision newer than the base, the path as it is there
    /// (`path@rev`).
    pub(crate) fn pegged_at(
        &self,
        head: &[&str],
        path: &Path,
        rev: &str,
        cancel: Option<&CancellationToken>,
    ) -> IdeResult<Vec<u8>> {
        match self.remote(&[args(head), args(["-r", rev]), vec![target(path)]].concat(), cancel) {
            Err(e) if is_absent(&e) => self.remote(&[args(head), vec![pegged(path, rev)]].concat(), cancel),
            result => result,
        }
    }

    pub(crate) fn text_at(&self, path: &Path, rev: &Rev, encoding: TextEncoding) -> IdeResult<Option<String>> {
        Ok(self.bytes_at(path, rev)?.map(|b| decode(&b, encoding)))
    }

    /// Fails with the first path that is not in this working copy.
    pub(crate) fn require_inside(&self, paths: &[PathBuf]) -> IdeResult<()> {
        match paths.iter().find(|p| !p.starts_with(&self.root)) {
            Some(outside) => Err(IdeError::invalid(format!(
                "{} is outside the Subversion working copy {}",
                outside.display(),
                self.root.display()
            ))),
            None => Ok(()),
        }
    }

    /// A repository path (`/trunk/src/a.txt`) as a working-copy-relative one;
    /// one outside the working copy keeps its repository path.
    pub(crate) fn rel_of_repo_path(&self, repo_path: &str) -> String {
        let base = self.repository.read().path.clone();
        if base == "/" {
            return repo_path.trim_start_matches('/').to_owned();
        }
        match repo_path.strip_prefix(&base) {
            Some("") => String::new(),
            Some(rest) if rest.starts_with('/') => rest[1..].to_owned(),
            _ => repo_path.to_owned(),
        }
    }
}

fn repository(info: &xml::Info) -> Repository {
    let path = info.relative_url.strip_prefix('^').unwrap_or(&info.relative_url);
    Repository {
        url: info.url.clone(),
        root_url: info.repository_root.clone(),
        uuid: info.repository_uuid.clone(),
        path: if path.is_empty() { "/".into() } else { unescape_url(path) },
        revision: info.revision,
    }
}

/// `%20` and other escapes of a URL path, as log paths spell it unescaped.
fn unescape_url(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let Some(byte) = path.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok())
        {
            out.push(byte);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `path` without `.` and `..` components, without touching the disk.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            part => out.push(part),
        }
    }
    out
}

pub(crate) fn decode(bytes: &[u8], encoding: TextEncoding) -> String {
    encoding.charset.decode(bytes).0.into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_revisions() {
        assert_eq!(Rev::parse(None), Rev::Base);
        assert_eq!(Rev::parse(Some("HEAD")), Rev::Base);
        assert_eq!(Rev::parse(Some("WT")), Rev::Working);
        assert_eq!(Rev::parse(Some("7^")), Rev::Other("6".into()));
        assert_eq!(Rev::parse(Some("r7")), Rev::Other("7".into()));
        assert_eq!(Rev::parse(Some("{2026-01-01}")), Rev::Other("{2026-01-01}".into()));
    }

    #[test]
    fn reads_the_standard_layout() {
        let layout = |p: &str| Layout::of(p).map(|l| (l.base, l.line, l.rest));
        assert_eq!(layout("/trunk"), Some((String::new(), "trunk".into(), String::new())));
        assert_eq!(layout("/proj/branches/x/src"), Some(("/proj".into(), "branches/x".into(), "/src".into())));
        assert_eq!(layout("/tags/v1"), Some((String::new(), "tags/v1".into(), String::new())));
        assert_eq!(layout("/proj/branches"), None);
        assert_eq!(layout("/"), None);
    }

    #[test]
    fn normalizes_moved_paths() {
        assert_eq!(normalize(Path::new("/w/nd/moved.txt/../../new.txt")), Path::new("/w/new.txt"));
        assert_eq!(normalize(Path::new("/w/./a")), Path::new("/w/a"));
    }

    #[test]
    fn unescapes_relative_urls() {
        assert_eq!(unescape_url("/branches/my%20branch/%E4%B8%AD"), "/branches/my branch/中");
        assert_eq!(unescape_url("/trunk"), "/trunk");
    }
}
