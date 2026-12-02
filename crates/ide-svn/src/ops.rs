//! What only Subversion has, without UI yet: update, cleanup, resolve,
//! locks, changelists, `svn:ignore`, switch, merge, checkout and relocate.
//!
//! Commands that may meet a conflict pass `--accept postpone`: in interactive
//! mode svn would otherwise ask how to resolve it on the terminal it does not have.

use crate::cli::{REMOTE, Svn, SvnContext, args, is_absent, is_login_required, target, url_target};
use crate::workspace::{BATCH, Layout, WorkingCopy};
use crate::xml;
use ide_core::error::ErrorKind;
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
        // An external reports its own repository's revision.
        .filter(|line| !line.contains("external"))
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

/// The property conflicts a `.prej` file describes: per property, svn's sentence
/// about it and, where it prints them, the local and incoming values.
pub(crate) fn property_conflicts(report: &str) -> Vec<ide_vcs::ConflictDetail> {
    // svn on Windows writes it in CRLF lines.
    let report = &report.replace("\r\n", "\n");
    let mut starts: Vec<usize> = report
        .match_indices("Trying to ")
        .map(|(i, _)| i)
        .filter(|i| *i == 0 || report[..*i].ends_with('\n'))
        .collect();
    starts.push(report.len());
    starts
        .windows(2)
        .map(|w| {
            let block = &report[w[0]..w[1]];
            let (text, values) = match block.find("<<<<<<< (local property value)\n") {
                Some(i) => (&block[..i], Some(&block[i..])),
                None => (block, None),
            };
            let between = |from: &str, to: &str| {
                let values = values?;
                let start = values.find(from)? + from.len();
                let start = start + values[start..].find('\n')? + 1;
                Some(values[start..start + values[start..].find(to)?].to_owned())
            };
            ide_vcs::ConflictDetail {
                kind: ide_vcs::ConflictKind::Property,
                description: text.split_whitespace().collect::<Vec<_>>().join(" "),
                property: text.split('\'').nth(1).map(str::to_owned),
                mine: between("<<<<<<<", "||||||| "),
                theirs: between("=======", ">>>>>>> "),
                incoming_delete: false,
                left: None,
                right: None,
            }
        })
        .collect()
}

fn targets(paths: &[PathBuf]) -> Vec<OsString> {
    paths.iter().map(|p| target(p)).collect()
}

impl WorkingCopy {
    /// `paths` inside the working copy, or its root for none given. Paths that are all
    /// outside it are an error, not the whole working copy.
    fn paths_or_root(&self, paths: &[PathBuf]) -> IdeResult<Vec<PathBuf>> {
        if paths.is_empty() {
            return Ok(vec![self.root().to_path_buf()]);
        }
        let inside = self.inside(paths);
        if inside.is_empty() {
            return Err(IdeError::invalid(format!("no path is in the working copy {}", self.root().display())));
        }
        Ok(inside)
    }

    /// `svn update` of `paths` (empty = the whole working copy) to `revision`
    /// (`None` = the newest); returns the revision reached. Conflicts are left
    /// for [`resolve`](Self::resolve).
    pub fn update(&self, paths: &[PathBuf], revision: Option<&str>, cancel: &CancellationToken) -> IdeResult<u64> {
        let mut argv = args(["update", "--accept", "postpone", "-r", revision.unwrap_or("HEAD")]);
        argv.extend(targets(&self.paths_or_root(paths)?));
        let out = String::from_utf8_lossy(&self.remote(&argv, Some(cancel))?).into_owned();
        let _ = self.refresh();
        reached_revision(&out).ok_or_else(|| IdeError::internal(format!("unexpected `svn update` output: {out}")))
    }

    /// `svn cleanup`: finishes or rolls back an interrupted operation and releases its lock.
    pub fn cleanup(&self, cancel: &CancellationToken) -> IdeResult<()> {
        // The lock an interrupted operation leaves is the checkout's, wherever this folder is in it.
        self.remote(&[args(["cleanup"]), vec![target(self.wc_root())]].concat(), Some(cancel)).map(|_| ())
    }

    /// Marks the conflicts of `paths` resolved, keeping `accept`'s side.
    pub fn resolve(&self, paths: &[PathBuf], accept: ResolveAccept) -> IdeResult<()> {
        self.require_inside(paths)?;
        for chunk in paths.chunks(BATCH) {
            // The default depth: a folder's own conflict, not every conflict below it.
            self.run(&[args(["resolve", "--accept", accept.arg()]), targets(chunk)].concat())?;
        }
        Ok(())
    }

    /// `svn lock`; `steal` takes a lock someone else holds.
    pub fn lock(&self, paths: &[PathBuf], comment: &str, steal: bool, cancel: &CancellationToken) -> IdeResult<()> {
        self.require_inside(paths)?;
        // From a file, as a commit message: `-m` takes a comment that names a file for a mistake.
        let mut file = tempfile::NamedTempFile::new()?;
        file.write_all(comment.as_bytes())?;
        file.flush()?;
        let mut argv = args(["lock", "--encoding", "UTF-8", "--force-log", "-F"]);
        argv.push(file.path().into());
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
            // `--`: a list name may start with `-`.
            Some(name) => args(["changelist", "--", name]),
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
        let mut argv = args(["switch", "--accept", "postpone", "-r", revision.unwrap_or("HEAD")]);
        argv.push("--".into());
        argv.push(url_target(url));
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
        argv.push("--".into());
        argv.push(url_target(source));
        argv.push(self.root().into());
        self.remote(&argv, Some(cancel)).map(|_| ())
    }

    /// `svn relocate`: the same repository moved, `url` being this working copy's
    /// new URL (another host or scheme, the same path in the repository).
    pub fn relocate(&self, url: &str, cancel: &CancellationToken) -> IdeResult<()> {
        let repository = self.current_repository();
        let path = if repository.path == "/" { "" } else { repository.path.as_str() };
        // The whole checkout moves: its URLs change from the old repository root to the new one.
        let new_root = url
            .trim_end_matches('/')
            .strip_suffix(&repository.url[repository.root_url.len()..])
            .ok_or_else(|| IdeError::invalid(format!("the new URL must end with {path}, like the current one")))?;
        let argv =
            [args(["relocate", "--", &repository.root_url, new_root]), vec![self.wc_root().as_os_str().to_owned()]]
                .concat();
        self.remote(&argv, Some(cancel))?;
        self.refresh()
    }

    /// The lines of development of the standard layout the working copy can
    /// switch to: `trunk`, `branches/*`, `tags/*`, the current one marked. Empty
    /// outside that layout. Contacts the server.
    pub fn lines(&self, cancel: &CancellationToken) -> IdeResult<Vec<ide_vcs::Branch>> {
        let repository = self.current_repository();
        let Some(layout) = Layout::of(&repository.path) else { return Ok(Vec::new()) };
        // The layout's folder as svn printed it: unescaped (a project in `my project/`).
        let base = format!("{}{}", repository.root_url, escape_path(&layout.base));
        // Listed again at most once a minute (the current one is marked afresh each time).
        if let Some((at, url, lines)) = self.lines_cache.lock().as_ref()
            && *url == base
            && at.elapsed() < LINES_FRESH
        {
            return Ok(lines.iter().map(|b| ide_vcs::Branch { current: b.name == layout.line, ..b.clone() }).collect());
        }
        let mut lines = Vec::new();
        let list =
            |url: &str| self.remote(&[args(["list", "--xml", "--"]), vec![url_target(url)]].concat(), Some(cancel));
        let folders: Vec<xml::ListEntry> = match list(&base) {
            Ok(out) => xml::lists(&out)?.into_iter().flat_map(|(_, e)| e).filter(|e| e.kind == "dir").collect(),
            // A server that authorizes by path may refuse the project folder (or, at the
            // repository root, the root) while `trunk`, `branches` and `tags` are readable: each
            // is asked on its own. svnserve refuses a path as it asks for a login (E170001).
            Err(e) if e.kind == ErrorKind::PermissionDenied || is_login_required(&e) => {
                let found = self.readable_lines(&base, cancel);
                if found.is_empty() {
                    return Err(e);
                }
                found
            }
            Err(e) => return Err(e),
        };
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
            let out = list(&format!("{base}/{group}"))?;
            for (_, entries) in xml::lists(&out)? {
                for entry in entries.iter().filter(|e| e.kind == "dir") {
                    lines.push(line(format!("{group}/{}", entry.name), entry));
                }
            }
        }
        *self.lines_cache.lock() = Some((std::time::Instant::now(), base, lines.clone()));
        Ok(lines)
    }

    /// `trunk`, `branches` and `tags` of `base` that can be read, as `svn list` of `base` would
    /// list them.
    fn readable_lines(&self, base: &str, cancel: &CancellationToken) -> Vec<xml::ListEntry> {
        ["trunk", "branches", "tags"]
            .into_iter()
            .filter_map(|name| {
                let url = format!("{base}/{name}");
                let out = self.remote(&[args(["info", "--xml", "--"]), vec![url_target(&url)]].concat(), Some(cancel));
                let info = xml::info(&out.ok()?).ok()?.into_iter().next()?;
                (info.kind == "dir").then(|| xml::ListEntry {
                    name: name.to_owned(),
                    kind: info.kind,
                    size: None,
                    revision: info.last_changed_revision,
                    time_ms: info.last_changed_ms,
                })
            })
            .collect()
    }

    /// The URL of line `line` (`trunk`, `branches/x`) for this working copy:
    /// the same subfolder when it is one.
    fn line_url(&self, line: &str) -> IdeResult<String> {
        let repository = self.current_repository();
        let layout = Layout::of(&repository.path)
            .ok_or_else(|| IdeError::invalid("the working copy is not in a trunk / branches / tags layout"))?;
        if line != "trunk" && !line.starts_with("branches/") && !line.starts_with("tags/") {
            return Err(IdeError::invalid(format!("{line} is not trunk, a branch or a tag")));
        }
        Ok(format!("{}{}", repository.root_url, escape_path(&format!("{}/{line}{}", layout.base, layout.rest))))
    }

    /// `svn switch` to line `line` (`trunk`, `branches/x`, `tags/x`).
    pub fn switch_line(&self, line: &str, cancel: &CancellationToken) -> IdeResult<u64> {
        let url = self.line_url(line)?;
        self.switch(&url, None, cancel)
    }

    /// Create Branch or Tag: a server-side `svn copy` of the working copy's line at
    /// its newest revision to `line` (`branches/x`, `tags/x`); returns the new revision.
    pub fn create_line(&self, line: &str, message: &str, cancel: &CancellationToken) -> IdeResult<u64> {
        // A new line: the list is read again next time.
        *self.lines_cache.lock() = None;
        let repository = self.current_repository();
        let layout = Layout::of(&repository.path)
            .ok_or_else(|| IdeError::invalid("the working copy is not in a trunk / branches / tags layout"))?;
        let source = format!("{}{}", repository.root_url, escape_path(&format!("{}/{}", layout.base, layout.line)));
        let to = format!("{}{}", repository.root_url, escape_path(&format!("{}/{line}", layout.base)));
        // `branches/` would copy into `branches` itself (as `branches/trunk`); `.` and `..`
        // would name another folder.
        let name = line.strip_prefix("branches/").or_else(|| line.strip_prefix("tags/"));
        if line == layout.line || name.is_none_or(|n| n.split('/').any(|s| matches!(s, "" | "." | ".."))) {
            return Err(IdeError::invalid(format!("{line} is not a new branch or tag")));
        }
        // `svn copy` into a folder that exists copies into it (`branches/x/trunk`) and succeeds.
        let exists = self.remote(&[args(["info", "--xml", "--"]), vec![url_target(&to)]].concat(), Some(cancel));
        match exists {
            Ok(_) => return Err(IdeError::invalid(format!("{line} already exists"))),
            Err(e) if is_absent(&e) => {}
            Err(e) => return Err(e),
        }
        let mut text = tempfile::NamedTempFile::new()?;
        text.write_all(message.as_bytes())?;
        text.flush()?;
        let mut argv = args(["copy", "--parents", "--encoding", "UTF-8", "-F"]);
        argv.push(text.path().into());
        argv.extend(["--".into(), format!("{source}@HEAD").into(), url_target(&to)]);
        let out = String::from_utf8_lossy(&self.remote(&argv, Some(cancel))?).into_owned();
        committed_revision(&out).ok_or_else(|| IdeError::internal(format!("unexpected `svn copy` output: {out}")))
    }

    /// The merge editor's versions of conflicted `path`, from the files svn
    /// left and names in `svn info`: base (`.rOLD`, a merge's left side), yours
    /// (`.mine`, `.working`) and theirs (`.rNEW`, a merge's right side), and the
    /// working file with svn's conflict markers as the merge to start from.
    pub fn merge_versions(&self, path: &Path, encoding: ide_vcs::TextEncoding) -> IdeResult<ide_vcs::MergeVersions> {
        let conflict = self
            .conflicts_of(path)?
            .into_iter()
            .find(|c| c.kind == "text")
            .ok_or_else(|| IdeError::invalid(format!("{} has no text conflict", path.display())))?;
        let read = |file: &Option<String>| file.as_ref().and_then(|f| std::fs::read(self.abs(f)).ok());
        let blobs = [
            read(&conflict.base_file),
            read(&conflict.mine_file),
            read(&conflict.theirs_file),
            std::fs::read(path).ok(),
        ];
        // "Server version r5" after an update; "Merged from branches/x@6" after a merge.
        let incoming = conflict.right.as_ref();
        let sides = ide_vcs::MergeSides {
            operation: Some(conflict.operation.clone()),
            reversed: false,
            branch: ide_vcs::Backend::head_label(self),
            commit: incoming.and_then(|v| v.revision).map(|r| format!("r{r}")),
            other_branch: incoming
                .filter(|_| conflict.operation == "merge")
                .and_then(|v| Layout::of(&v.path))
                .map(|layout| layout.line),
        };
        if blobs.iter().flatten().any(|b| b.contains(&0)) {
            return Ok(ide_vcs::MergeVersions {
                binary: true,
                base: None,
                ours: None,
                theirs: None,
                sides,
                merged: None,
            });
        }
        let [base, ours, theirs, merged] = blobs.map(|b| b.map(|b| crate::workspace::decode(&b, encoding)));
        Ok(ide_vcs::MergeVersions { binary: false, base, ours, theirs, sides, merged })
    }

    pub(crate) fn conflicts_of(&self, path: &Path) -> IdeResult<Vec<xml::Conflict>> {
        let out = self.run(&[args(["info", "--xml"]), vec![target(path)]].concat())?;
        Ok(xml::info(&out)?.into_iter().next().map(|info| info.conflicts).unwrap_or_default())
    }

    /// The conflicts of `path`, for the conflicts dialog: a text conflict (the merge
    /// editor's), each property in conflict with both values, a tree conflict in svn's words.
    pub fn conflict_details(&self, path: &Path) -> IdeResult<Vec<ide_vcs::ConflictDetail>> {
        let mut details = Vec::new();
        for conflict in self.conflicts_of(path)? {
            match conflict.kind.as_str() {
                "text" => details.push(ide_vcs::ConflictDetail {
                    kind: ide_vcs::ConflictKind::Text,
                    description: format!("text conflict upon {}", conflict.operation),
                    property: None,
                    mine: None,
                    theirs: None,
                    incoming_delete: false,
                    left: None,
                    right: None,
                }),
                "property" => {
                    let report = conflict.prop_file.as_ref().and_then(|f| std::fs::read(self.abs(f)).ok());
                    let report = String::from_utf8_lossy(&report.unwrap_or_default()).into_owned();
                    details.extend(property_conflicts(&report));
                }
                "tree" => {
                    let revision = |v: &Option<xml::ConflictVersion>| v.as_ref()?.revision.map(|r| r.to_string());
                    details.push(ide_vcs::ConflictDetail {
                        kind: ide_vcs::ConflictKind::Tree,
                        description: self.tree_conflict_text(path).unwrap_or_else(|| tree_description(&conflict)),
                        property: None,
                        mine: None,
                        theirs: None,
                        incoming_delete: conflict.action == "delete",
                        left: revision(&conflict.left),
                        right: revision(&conflict.right),
                    });
                }
                _ => {}
            }
        }
        Ok(details)
    }

    /// svn's own words for the tree conflict of `path` (`svn info`: "local file edit,
    /// incoming file delete or move upon update"), which `--xml` does not give.
    fn tree_conflict_text(&self, path: &Path) -> Option<String> {
        let out = self.run(&[args(["info"]), vec![target(path)]].concat()).ok()?;
        let text = String::from_utf8_lossy(&out);
        text.lines().find_map(|l| l.strip_prefix("Tree conflict: ")).map(|l| l.trim().to_owned())
    }

    /// Resolves a tree conflict whose incoming change deleted `path` by taking
    /// the deletion: the local item (kept by svn as a scheduled copy) goes too.
    pub fn accept_incoming_delete(&self, path: &Path) -> IdeResult<()> {
        // Only for that conflict: a stale dialog (resolved in a terminal meanwhile) must not
        // delete a file that is fine now.
        let incoming_delete = self.conflicts_of(path)?.iter().any(|c| c.kind == "tree" && c.action == "delete");
        if !incoming_delete {
            return Err(IdeError::invalid(format!(
                "{} has no tree conflict with an incoming deletion",
                self.rel(path)
            )));
        }
        self.resolve(&[path.to_path_buf()], ResolveAccept::Working)?;
        if path.symlink_metadata().is_ok() {
            self.run(&[args(["delete", "--force"]), vec![target(path)]].concat())?;
        }
        Ok(())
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
            None => self.run(&[args(["propdel", "--", name]), vec![target(path)]].concat()).map(|_| ()),
            Some(value) => {
                let mut file = tempfile::NamedTempFile::new()?;
                file.write_all(value.as_bytes())?;
                file.flush()?;
                let mut argv = args(["propset"]);
                // `--encoding` applies to svn's own text properties only; others keep the bytes as written.
                if name.starts_with("svn:") {
                    argv.extend(args(["--encoding", "UTF-8"]));
                }
                argv.push("-F".into());
                argv.push(file.path().into());
                argv.extend(args(["--", name]));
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
        Self::checkout_reporting(url, revision, dest, depth, ctx, cancel, &|_| {})
    }

    /// [`checkout`](Self::checkout), with svn's progress lines (`A    src/main.rs`) passed to
    /// `on_line` as they come.
    pub fn checkout_reporting(
        url: &str,
        revision: Option<&str>,
        dest: &Path,
        depth: Depth,
        ctx: Arc<SvnContext>,
        cancel: &CancellationToken,
        on_line: &dyn Fn(String),
    ) -> IdeResult<WorkingCopy> {
        // svn runs in the parent: a relative `dest` would be taken from there a second time.
        let dest = &std::path::absolute(dest)?;
        let parent = dest.parent().filter(|p| p.is_dir()).unwrap_or(Path::new("."));
        let svn = Svn::new(ctx.clone(), parent)?;
        let argv = [
            args(["checkout", "--depth", depth.arg(), "-r", revision.unwrap_or("HEAD")]),
            vec!["--".into(), url_target(url), dest.as_os_str().to_owned()],
        ]
        .concat();
        svn.run_streaming(&argv, REMOTE, Some(cancel), Some(on_line))?;
        WorkingCopy::discover(dest, ctx)?
            .ok_or_else(|| IdeError::internal(format!("no working copy at {}", dest.display())))
    }
}

/// A tree conflict described as svn does, from its `--xml` fields: the local side is the
/// victim's kind, the incoming side the kind of what came in (the right version, or the left
/// one when nothing came in).
fn tree_description(c: &xml::Conflict) -> String {
    let kind_of = |v: &Option<xml::ConflictVersion>| v.as_ref().map(|v| v.kind.clone()).filter(|k| k != "none");
    let incoming = kind_of(&c.right).or_else(|| kind_of(&c.left)).unwrap_or_else(|| c.node_kind.clone());
    let reason = match c.reason.as_str() {
        "edited" | "edit" => "edit",
        "deleted" | "delete" => "delete",
        "added" | "add" => "add",
        "replaced" | "replace" => "replace",
        "obstructed" => "obstruction",
        other => other,
    }
    .replace('-', " ");
    let action = match c.action.as_str() {
        "delete" => "delete or move".to_owned(),
        other => other.replace('-', " "),
    };
    format!("local {} {reason}, incoming {incoming} {action} upon {}", c.node_kind, c.operation)
}

/// How long a listing of the lines of development is used again.
const LINES_FRESH: std::time::Duration = std::time::Duration::from_secs(60);

/// A repository path (as svn prints it, unescaped) for a URL: `/branches/a%20b` names the
/// folder `a%20b`, so `%`, spaces and non-ASCII bytes are escaped; `/` separates.
fn escape_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'.'
            | b'_'
            | b'~'
            | b'/'
            | b'!'
            | b'$'
            | b'&'
            | b'\''
            | b'('
            | b')'
            | b'*'
            | b'+'
            | b','
            | b';'
            | b'='
            | b':'
            | b'@' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_repository_paths_for_urls() {
        assert_eq!(escape_path("/branches/a%20b"), "/branches/a%2520b");
        assert_eq!(escape_path("/branches/my branch/分支"), "/branches/my%20branch/%E5%88%86%E6%94%AF");
        assert_eq!(escape_path("/tags/v1.0-rc+1@x"), "/tags/v1.0-rc+1@x");
    }

    #[test]
    fn describes_tree_conflicts_as_svn_does() {
        let side =
            |kind: &str| Some(xml::ConflictVersion { revision: Some(2), path: "trunk/x".into(), kind: kind.into() });
        let conflict = |node: &str, reason: &str, action: &str, left, right| xml::Conflict {
            kind: "tree".into(),
            operation: "update".into(),
            base_file: None,
            mine_file: None,
            theirs_file: None,
            prop_file: None,
            node_kind: node.into(),
            reason: reason.into(),
            action: action.into(),
            left,
            right,
        };
        // A local file where a folder came in: the incoming side is the folder.
        let c = conflict("file", "unversioned", "add", None, side("dir"));
        assert_eq!(tree_description(&c), "local file unversioned, incoming dir add upon update");
        let c = conflict("file", "edited", "delete", side("file"), side("none"));
        assert_eq!(tree_description(&c), "local file edit, incoming file delete or move upon update");
        let c = conflict("file", "moved-away", "edit", side("file"), side("file"));
        assert_eq!(tree_description(&c), "local file moved away, incoming file edit upon update");
    }

    #[test]
    fn reads_property_conflict_reports() {
        // p.txt.prej of svn 1.15.
        let report = "Trying to change property 'color'\nbut the property has already been locally changed to a different value.\n<<<<<<< (local property value)\nmine||||||| (incoming 'changed from' value)\nbase=======\ntheirs>>>>>>> (incoming 'changed to' value)\n";
        let conflicts = property_conflicts(report);
        assert_eq!(conflicts.len(), 1);
        assert_eq!(conflicts[0].property.as_deref(), Some("color"));
        assert_eq!((conflicts[0].mine.as_deref(), conflicts[0].theirs.as_deref()), (Some("mine"), Some("theirs")));
        assert!(conflicts[0].description.starts_with("Trying to change property 'color' but the property"));
        let windows = property_conflicts(&report.replace('\n', "\r\n"));
        assert_eq!((windows[0].mine.as_deref(), windows[0].theirs.as_deref()), (Some("mine"), Some("theirs")));
        let deleted = "Trying to delete property 'x'\nbut the local property value is different.\n";
        assert_eq!(property_conflicts(deleted)[0].mine, None);
    }

    #[test]
    fn reads_reached_revision() {
        assert_eq!(reached_revision("Updating '.':\nU    a.txt\nUpdated to revision 7.\n"), Some(7));
        assert_eq!(reached_revision("Updating '.':\nAt revision 6.\n"), Some(6));
        assert_eq!(reached_revision("Summary of updates:\n  Updated 'a' to r5.\n  Updated 'b' to r6.\n"), Some(6));
        assert_eq!(reached_revision("A    wc/a.txt\nChecked out revision 3.\n"), Some(3));
        assert_eq!(reached_revision("nothing"), None);
        let externals = "Updating '.':\nFetching external item into 'ext':\nUpdated external to revision 90.\n\nUpdated to revision 7.\n";
        assert_eq!(reached_revision(externals), Some(7));
    }
}
