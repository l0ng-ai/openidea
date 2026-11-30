//! What only Subversion has, without UI yet: update, cleanup, resolve,
//! locks, changelists, `svn:ignore`, switch, merge, checkout and relocate.
//!
//! Commands that may meet a conflict pass `--accept postpone`: in interactive
//! mode svn would otherwise ask how to resolve it on the terminal it does not have.

use crate::cli::{REMOTE, Svn, SvnContext, args, target};
use crate::workspace::{BATCH, Layout, WorkingCopy};
use crate::xml;
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// How `svn resolve` settles a conflict.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResolveAccept {
    /// The working file as the user (or a merge tool) left it.
    Working,
    /// The version before the conflicting change.
    Base,
    /// The whole file as it was locally.
    MineFull,
    /// The whole file as the repository has it.
    TheirsFull,
    /// Local side of the conflicting hunks only.
    MineConflict,
    /// Repository side of the conflicting hunks only.
    TheirsConflict,
}

impl ResolveAccept {
    fn arg(self) -> &'static str {
        match self {
            ResolveAccept::Working => "working",
            ResolveAccept::Base => "base",
            ResolveAccept::MineFull => "mine-full",
            ResolveAccept::TheirsFull => "theirs-full",
            ResolveAccept::MineConflict => "mine-conflict",
            ResolveAccept::TheirsConflict => "theirs-conflict",
        }
    }
}

/// How much of a folder a checkout brings.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Depth {
    Empty,
    Files,
    Immediates,
    #[default]
    Infinity,
}

impl Depth {
    fn arg(self) -> &'static str {
        match self {
            Depth::Empty => "empty",
            Depth::Files => "files",
            Depth::Immediates => "immediates",
            Depth::Infinity => "infinity",
        }
    }
}

/// The revision `svn update` / `switch` / `checkout` reports reaching: `At
/// revision 7.`, `Updated to revision 7.`, `Checked out revision 7.`, and per
/// target `Updated 'a' to r7.`
pub(crate) fn reached_revision(output: &str) -> Option<u64> {
    output
        .lines()
        .filter_map(|line| {
            let line = line.trim().trim_end_matches('.');
            line.rsplit_once(" revision ")
                .map(|(_, n)| n)
                .or_else(|| line.rsplit_once(" to r").map(|(_, n)| n))
                .and_then(|n| n.parse().ok())
        })
        .max()
}

/// The revision `svn commit` / `svn copy` printed: `Committed revision 7.`
pub(crate) fn committed_revision(output: &str) -> Option<u64> {
    output.lines().find_map(|l| l.strip_prefix("Committed revision ")?.trim_end_matches('.').parse().ok())
}

fn targets(paths: &[PathBuf]) -> Vec<OsString> {
    paths.iter().map(|p| target(p)).collect()
}

impl WorkingCopy {
    fn paths_or_root(&self, paths: &[PathBuf]) -> Vec<PathBuf> {
        let inside = self.inside(paths);
        if inside.is_empty() { vec![self.root().to_path_buf()] } else { inside }
    }

    /// `svn update` of `paths` (empty = the whole working copy) to `revision`
    /// (`None` = the newest); returns the revision reached. Conflicts are left
    /// for [`resolve`](Self::resolve).
    pub fn update(&self, paths: &[PathBuf], revision: Option<&str>, cancel: &CancellationToken) -> IdeResult<u64> {
        let mut argv = args(["update", "--accept", "postpone", "-r", revision.unwrap_or("HEAD")]);
        argv.extend(targets(&self.paths_or_root(paths)));
        let out = String::from_utf8_lossy(&self.remote(&argv, Some(cancel))?).into_owned();
        let _ = self.refresh();
        reached_revision(&out).ok_or_else(|| IdeError::internal(format!("unexpected `svn update` output: {out}")))
    }

    /// `svn cleanup`: finishes or rolls back an interrupted operation and releases its lock.
    pub fn cleanup(&self, cancel: &CancellationToken) -> IdeResult<()> {
        self.remote(&[args(["cleanup"]), vec![target(self.root())]].concat(), Some(cancel)).map(|_| ())
    }

    /// Marks the conflicts of `paths` resolved, keeping `accept`'s side.
    pub fn resolve(&self, paths: &[PathBuf], accept: ResolveAccept) -> IdeResult<()> {
        self.require_inside(paths)?;
        for chunk in paths.chunks(BATCH) {
            self.run(&[args(["resolve", "--depth", "infinity", "--accept", accept.arg()]), targets(chunk)].concat())?;
        }
        Ok(())
    }

    /// `svn lock`; `steal` takes a lock someone else holds.
    pub fn lock(&self, paths: &[PathBuf], comment: &str, steal: bool, cancel: &CancellationToken) -> IdeResult<()> {
        self.require_inside(paths)?;
        let mut argv = args(["lock", "-m", comment]);
        if steal {
            argv.push("--force".into());
        }
        argv.extend(targets(paths));
        self.remote(&argv, Some(cancel)).map(|_| ())
    }

    /// `svn unlock`; `force` breaks a lock this working copy does not hold.
    pub fn unlock(&self, paths: &[PathBuf], force: bool, cancel: &CancellationToken) -> IdeResult<()> {
        self.require_inside(paths)?;
        let mut argv = args(["unlock"]);
        if force {
            argv.push("--force".into());
        }
        argv.extend(targets(paths));
        self.remote(&argv, Some(cancel)).map(|_| ())
    }

    /// Moves `paths` to the svn changelist `name`, or out of any with `None`.
    /// [`entries`](Self::entries) reports each file's changelist.
    pub fn set_changelist(&self, paths: &[PathBuf], name: Option<&str>) -> IdeResult<()> {
        self.require_inside(paths)?;
        let head = match name {
            Some(name) => args(["changelist", name]),
            None => args(["changelist", "--remove"]),
        };
        for chunk in paths.chunks(BATCH) {
            self.run(&[head.clone(), targets(chunk)].concat())?;
        }
        Ok(())
    }

    /// The `svn:ignore` patterns of `dir`.
    pub fn ignore_patterns(&self, dir: &Path) -> IdeResult<Vec<String>> {
        match self.run(&[args(["propget", "svn:ignore"]), vec![target(dir)]].concat()) {
            Ok(out) => Ok(String::from_utf8_lossy(&out)
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .map(str::to_owned)
                .collect()),
            // W200017: the property is not set.
            Err(e) if e.message.contains("200017:") => Ok(Vec::new()),
            Err(e) => Err(e),
        }
    }

    /// Adds `pattern` to the `svn:ignore` of `dir` (a versioned folder).
    pub fn ignore(&self, dir: &Path, pattern: &str) -> IdeResult<()> {
        self.require_inside(&[dir.to_path_buf()])?;
        let mut patterns = self.ignore_patterns(dir)?;
        if patterns.iter().any(|p| p == pattern) {
            return Ok(());
        }
        patterns.push(pattern.to_owned());
        let mut value = tempfile::NamedTempFile::new()?;
        value.write_all(format!("{}\n", patterns.join("\n")).as_bytes())?;
        value.flush()?;
        let mut argv = args(["propset", "svn:ignore", "--encoding", "UTF-8", "-F"]);
        argv.push(value.path().into());
        argv.push(target(dir));
        self.run(&argv).map(|_| ())
    }

    /// `svn switch` of the whole working copy to `url` (another branch);
    /// returns the revision reached.
    pub fn switch(&self, url: &str, revision: Option<&str>, cancel: &CancellationToken) -> IdeResult<u64> {
        let mut argv = args(["switch", "--accept", "postpone", "-r", revision.unwrap_or("HEAD"), url]);
        // `switch`, `merge` and `relocate` take their working-copy path as written: no peg revision.
        argv.push(self.root().into());
        let out = String::from_utf8_lossy(&self.remote(&argv, Some(cancel))?).into_owned();
        self.refresh()?;
        reached_revision(&out).ok_or_else(|| IdeError::internal(format!("unexpected `svn switch` output: {out}")))
    }

    /// `svn merge` of `source` (a URL, `^/branches/x`) into the working copy:
    /// every eligible revision, or `revisions` (`-c` syntax: `5`, `5,7`, `3-9`).
    /// Conflicts are left for [`resolve`](Self::resolve); nothing is committed.
    pub fn merge(&self, source: &str, revisions: Option<&str>, cancel: &CancellationToken) -> IdeResult<()> {
        let mut argv = args(["merge", "--accept", "postpone"]);
        if let Some(revisions) = revisions {
            argv.extend(args(["-c", revisions]));
        }
        argv.push(source.into());
        argv.push(self.root().into());
        self.remote(&argv, Some(cancel)).map(|_| ())
    }

    /// `svn relocate`: the same repository moved to `url` (new host or scheme).
    pub fn relocate(&self, url: &str, cancel: &CancellationToken) -> IdeResult<()> {
        self.remote(&[args(["relocate", url]), vec![self.root().into()]].concat(), Some(cancel))?;
        self.refresh()
    }

    /// The lines of development of the standard layout the working copy can
    /// switch to: `trunk`, `branches/*`, `tags/*`, the current one marked. Empty
    /// outside that layout. Contacts the server.
    pub fn lines(&self, cancel: &CancellationToken) -> IdeResult<Vec<ide_vcs::Branch>> {
        let repository = self.repository();
        let Some(layout) = Layout::of(&repository.path) else { return Ok(Vec::new()) };
        let base = format!("{}{}", repository.root_url, layout.base);
        let mut lines = Vec::new();
        let top = xml::lists(&self.remote(&args(["list", "--xml", &base]), Some(cancel))?)?;
        let folders: Vec<xml::ListEntry> = top.into_iter().flat_map(|(_, e)| e).filter(|e| e.kind == "dir").collect();
        let line = |name: String, entry: &xml::ListEntry| ide_vcs::Branch {
            current: name == layout.line,
            name,
            remote: false,
            upstream: None,
            tracked_tip: None,
            ahead: 0,
            behind: 0,
            outgoing: None,
            last_commit_ms: entry.time_ms,
            commit: entry.revision.map(|r| r.to_string()).unwrap_or_default(),
        };
        if let Some(trunk) = folders.iter().find(|e| e.name == "trunk") {
            lines.push(line("trunk".into(), trunk));
        }
        for group in ["branches", "tags"] {
            if !folders.iter().any(|e| e.name == group) {
                continue;
            }
            let out = self.remote(&args(["list", "--xml", &format!("{base}/{group}")]), Some(cancel))?;
            for (_, entries) in xml::lists(&out)? {
                for entry in entries.iter().filter(|e| e.kind == "dir") {
                    lines.push(line(format!("{group}/{}", entry.name), entry));
                }
            }
        }
        Ok(lines)
    }

    /// The URL of line `line` (`trunk`, `branches/x`) for this working copy:
    /// the same subfolder when it is one.
    fn line_url(&self, line: &str) -> IdeResult<String> {
        let repository = self.repository();
        let layout = Layout::of(&repository.path)
            .ok_or_else(|| IdeError::invalid("the working copy is not in a trunk / branches / tags layout"))?;
        if line != "trunk" && !line.starts_with("branches/") && !line.starts_with("tags/") {
            return Err(IdeError::invalid(format!("{line} is not trunk, a branch or a tag")));
        }
        Ok(format!("{}{}/{line}{}", repository.root_url, layout.base, layout.rest))
    }

    /// `svn switch` to line `line` (`trunk`, `branches/x`, `tags/x`).
    pub fn switch_line(&self, line: &str, cancel: &CancellationToken) -> IdeResult<u64> {
        let url = self.line_url(line)?;
        self.switch(&url, None, cancel)
    }

    /// Create Branch or Tag: a server-side `svn copy` of the working copy's line at
    /// its newest revision to `line` (`branches/x`, `tags/x`); returns the new revision.
    pub fn create_line(&self, line: &str, message: &str, cancel: &CancellationToken) -> IdeResult<u64> {
        let repository = self.repository();
        let layout = Layout::of(&repository.path)
            .ok_or_else(|| IdeError::invalid("the working copy is not in a trunk / branches / tags layout"))?;
        let source = format!("{}{}/{}", repository.root_url, layout.base, layout.line);
        let to = format!("{}{}/{line}", repository.root_url, layout.base);
        if line == layout.line || !(line.starts_with("branches/") || line.starts_with("tags/")) {
            return Err(IdeError::invalid(format!("{line} is not a new branch or tag")));
        }
        let mut text = tempfile::NamedTempFile::new()?;
        text.write_all(message.as_bytes())?;
        text.flush()?;
        let mut argv = args(["copy", "--parents", "--encoding", "UTF-8", "-F"]);
        argv.push(text.path().into());
        argv.extend(args([format!("{source}@HEAD"), to]));
        let out = String::from_utf8_lossy(&self.remote(&argv, Some(cancel))?).into_owned();
        committed_revision(&out).ok_or_else(|| IdeError::internal(format!("unexpected `svn copy` output: {out}")))
    }

    /// The versioned properties of `path` (`svn:ignore`, `svn:needs-lock`, custom ones).
    pub fn properties(&self, path: &Path) -> IdeResult<Vec<(String, String)>> {
        self.require_inside(&[path.to_path_buf()])?;
        xml::properties(&self.run(&[args(["proplist", "-v", "--xml"]), vec![target(path)]].concat())?)
    }

    /// Sets property `name` of `path` to `value`, or deletes it with `None`.
    pub fn set_property(&self, path: &Path, name: &str, value: Option<&str>) -> IdeResult<()> {
        self.require_inside(&[path.to_path_buf()])?;
        match value {
            None => self.run(&[args(["propdel", name]), vec![target(path)]].concat()).map(|_| ()),
            Some(value) => {
                let mut file = tempfile::NamedTempFile::new()?;
                file.write_all(value.as_bytes())?;
                file.flush()?;
                let mut argv = args(["propset", name]);
                // `--encoding` applies to svn's own text properties only; others keep the bytes as written.
                if name.starts_with("svn:") {
                    argv.extend(args(["--encoding", "UTF-8"]));
                }
                argv.push("-F".into());
                argv.push(file.path().into());
                argv.push(target(path));
                self.run(&argv).map(|_| ())
            }
        }
    }

    /// `svn checkout` of `url` into `dest` ("Get from Version Control").
    pub fn checkout(
        url: &str,
        revision: Option<&str>,
        dest: &Path,
        depth: Depth,
        ctx: Arc<SvnContext>,
        cancel: &CancellationToken,
    ) -> IdeResult<WorkingCopy> {
        let parent = dest.parent().filter(|p| p.is_dir()).unwrap_or(Path::new("."));
        let svn = Svn::new(ctx.clone(), parent)?;
        let argv = [
            args(["checkout", "--depth", depth.arg(), "-r", revision.unwrap_or("HEAD"), url]),
            vec![dest.as_os_str().to_owned()],
        ]
        .concat();
        svn.run(&argv, REMOTE, Some(cancel))?;
        WorkingCopy::discover(dest, ctx)?
            .ok_or_else(|| IdeError::internal(format!("no working copy at {}", dest.display())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_reached_revision() {
        assert_eq!(reached_revision("Updating '.':\nU    a.txt\nUpdated to revision 7.\n"), Some(7));
        assert_eq!(reached_revision("Updating '.':\nAt revision 6.\n"), Some(6));
        assert_eq!(reached_revision("Summary of updates:\n  Updated 'a' to r5.\n  Updated 'b' to r6.\n"), Some(6));
        assert_eq!(reached_revision("A    wc/a.txt\nChecked out revision 3.\n"), Some(3));
        assert_eq!(reached_revision("nothing"), None);
    }
}
