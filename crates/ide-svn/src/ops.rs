//! What only Subversion has, without UI yet: update, cleanup, resolve,
//! locks, changelists, `svn:ignore`, switch, merge, checkout and relocate.
//!
//! Commands that may meet a conflict pass `--accept postpone`: in interactive
//! mode svn would otherwise ask how to resolve it on the terminal it does not have.

use crate::cli::{REMOTE, Svn, SvnContext, args, is_absent, target, url_target};
use crate::workspace::{BATCH, Layout, Repository, WorkingCopy, unescape_url};
use crate::xml;
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::ffi::OsString;
use std::io::{Read, Write};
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

/// Eligible source revision returned by `svn mergeinfo --show-revs eligible`.
#[derive(Clone, Debug, PartialEq)]
pub struct EligibleRevision {
    pub revision: u64,
    pub author: String,
    pub time_ms: f64,
    pub message: String,
}

/// Paginated response from [`WorkingCopy::eligible_revisions`].
#[derive(Clone, Debug, PartialEq)]
pub struct EligibleRevisionsPage {
    pub items: Vec<EligibleRevision>,
    pub has_more: bool,
    pub total: u32,
}

/// Options for Subversion Merge (`svn merge`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MergeOptions {
    pub source_url: String,
    pub revisions: Option<String>,
    pub reintegrate: bool,
    pub dry_run: bool,
    pub record_only: bool,
    pub ignore_ancestry: bool,
    pub force: bool,
    /// `None` (default), `"change"` (`-x -b`), `"all"` (`-x -w`), or `"eol"` (`-x --ignore-eol-style`).
    pub ignore_whitespace: Option<String>,
    /// Explicit merge depth (`--depth`), or `None` for SVN's default working copy depth.
    pub depth: Option<Depth>,
}

/// Summary counts and streamed output from `svn merge`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MergeResult {
    pub updated: u32,
    pub added: u32,
    pub deleted: u32,
    pub conflicted: u32,
    pub output: Vec<String>,
}

/// Valid Subversion source URL (`scheme://...` or repository-relative `^/...`).
fn validate_merge_source(url: &str) -> IdeResult<&str> {
    let trimmed = url.trim();
    if trimmed.is_empty() || !(trimmed.contains("://") || trimmed.starts_with("^/")) {
        return Err(IdeError::invalid("Select or enter a valid Subversion URL"));
    }
    Ok(trimmed)
}

/// Parses comma-separated revisions or ranges (`100:120`, `100-120`, `105,108`) into `-r`/`-c` args.
fn merge_revision_args(raw: &str) -> IdeResult<Vec<String>> {
    let mut out = Vec::new();
    for part in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let normalized = part.strip_prefix("-c").unwrap_or(part).trim();
        let range_norm = normalized.replace('-', ":");
        if let Some((a, b)) = range_norm.split_once(':') {
            let a_num: u64 = a
                .trim()
                .trim_start_matches(['r', 'R'])
                .parse()
                .map_err(|_| IdeError::invalid(format!("invalid revision: {part}")))?;
            let b_num: u64 = b
                .trim()
                .trim_start_matches(['r', 'R'])
                .parse()
                .map_err(|_| IdeError::invalid(format!("invalid revision: {part}")))?;
            out.push("-r".to_owned());
            out.push(format!("{a_num}:{b_num}"));
        } else {
            let n: u64 = normalized
                .trim_start_matches(['r', 'R'])
                .parse()
                .map_err(|_| IdeError::invalid(format!("invalid revision: {part}")))?;
            out.push("-c".to_owned());
            out.push(n.to_string());
        }
    }
    if out.is_empty() {
        return Err(IdeError::invalid("Select at least one revision or enter a revision range"));
    }
    Ok(out)
}

/// Strict 5-column parser for `svn update` / `svn merge` output lines, ignoring headers/summaries.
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

fn parse_merge_output(lines: Vec<String>) -> MergeResult {
    let mut res = MergeResult { output: lines, ..MergeResult::default() };
    for line in &res.output {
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

/// The most revisions Incoming, or Update Info grouped by changelist, reads at once: the newest.
pub const REVISIONS_LIMIT: u64 = 500;

/// Revisions given to one `svn log -r N -r M …` of [`WorkingCopy::source_revisions`].
const SOURCE_REVISIONS_PER_CALL: usize = 100;

/// `entries` of a verbose log as revisions with their files; a file under `repo_path` (the log's
/// location in the repository, percent-decoded as log paths are) is also given as its place under
/// `local_root`.
fn incoming_revisions(entries: Vec<xml::LogEntry>, repo_path: &str, local_root: &Path) -> Vec<IncomingRevision> {
    let prefix = repo_path.trim_end_matches('/').to_owned();
    let local = |path: &str| -> Option<PathBuf> {
        let rest = if prefix.is_empty() { Some(path) } else { path.strip_prefix(&prefix) }?;
        if !(rest.is_empty() || rest.starts_with('/')) {
            return None;
        }
        // Segment by segment: the platform's separators (`C:\wc\src\a.txt` on Windows, as
        // `svn update` prints it), and never a `..` out of the working copy.
        rest.split('/').filter(|s| !s.is_empty()).try_fold(local_root.to_path_buf(), |dir, segment| {
            (segment != "." && segment != "..").then(|| dir.join(segment))
        })
    };
    entries
        .into_iter()
        .map(|e| IncomingRevision {
            revision: e.revision,
            author: e.author,
            time_ms: e.time_ms,
            message: e.message,
            paths: e
                .paths
                .into_iter()
                .map(|p| IncomingPath {
                    local: local(&p.path),
                    action: p.action,
                    path: p.path,
                    kind: p.kind,
                    copy_from: p.copy_from,
                })
                .collect(),
        })
        .collect()
}

/// The lines of `svn update`'s output an [`UpdateResult`] keeps; all of them are streamed.
const UPDATE_OUTPUT_LINES: usize = 1000;

/// One `svn update`'s output, split: the files and folders of the working copy itself and, per
/// external svn fetched in the same run, the external's own (IntelliJ's `UpdateEventHandler` binds
/// those to the external's revision).
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct UpdateOutput {
    pub items: Vec<ide_vcs::UpdatedItem>,
    pub externals: Vec<(PathBuf, Vec<ide_vcs::UpdatedItem>, Option<u64>)>,
}

/// `Fetching external item into '/wc/ext':` starts an external's block.
fn external_start(line: &str) -> Option<&str> {
    line.strip_prefix("Fetching external item into '")?.strip_suffix("':")
}

/// The line that ends an external's block, with the revision it reached: `External at revision 12.`,
/// `Updated external to revision 3.`, `Checked out external at revision 3.`, `External export complete.`
fn external_end(line: &str) -> Option<Option<u64>> {
    let line = line.trim();
    let rev = |n: &str| n.strip_suffix('.').and_then(|n| n.parse().ok());
    if let Some(n) = line
        .strip_prefix("External at revision ")
        .or_else(|| line.strip_prefix("Updated external to revision "))
        .or_else(|| line.strip_prefix("Checked out external at revision "))
    {
        return Some(rev(n));
    }
    line.starts_with("External export complete").then_some(None)
}

/// The path in `Restored 'a b.txt'`, `Skipped 'it's.txt' -- Node remains in conflict`, `Skipped
/// missing target: 'x'`: from the first quote to the last one, a quote inside the name kept.
fn quoted_path(rest: &str) -> Option<&str> {
    let start = rest.find('\'')? + 1;
    let rest = &rest[start..];
    match rest.rfind("' -- ") {
        Some(end) => Some(&rest[..end]),
        None => rest.strip_suffix('\''),
    }
}

/// The files and folders `svn update` printed, with their action (see [`ide_vcs::UpdatedItem`]):
/// its lines of four status columns (contents, properties, lock, tree conflict) and a path, as
/// `U    a.txt`, ` U   dir`, `   C b.txt`, and `Restored 'x'`, `Skipped 'x'`. A relative path is
/// under `root`; a path is kept as svn printed it (a name may start or end with a space).
pub(crate) fn parse_update(output: &str, root: &Path) -> UpdateOutput {
    let path_of = |p: &str| {
        let p = PathBuf::from(p);
        if p.is_absolute() { p } else { root.join(p) }
    };
    let item = |line: &str| -> Option<ide_vcs::UpdatedItem> {
        let item = |path: &str, action: &str| ide_vcs::UpdatedItem {
            path: path_of(path),
            action: action.to_owned(),
            ..Default::default()
        };
        if let Some(rest) = line.strip_prefix("Restored ") {
            return quoted_path(rest).map(|p| item(p, "restored"));
        }
        if line.starts_with("Skipped") {
            return quoted_path(line).map(|p| item(p, "skipped"));
        }
        (updated_items(line) == 1 && !line[5..].trim().is_empty()).then(|| item(&line[5..], &line[..4]))
    };
    let mut out = UpdateOutput::default();
    let mut external: Option<(PathBuf, Vec<ide_vcs::UpdatedItem>)> = None;
    for line in output.lines() {
        if let Some(path) = external_start(line) {
            if let Some((root, items)) = external.take() {
                out.externals.push((root, items, None));
            }
            external = Some((path_of(path), Vec::new()));
        } else if let Some(reached) = external_end(line) {
            if let Some((root, items)) = external.take() {
                out.externals.push((root, items, reached));
            }
        } else if let Some(found) = item(line) {
            match &mut external {
                Some((_, items)) => items.push(found),
                None => out.items.push(found),
            }
        }
    }
    if let Some((root, items)) = external {
        out.externals.push((root, items, None));
    }
    out
}

/// How many files and folders Update Info shows for `items`: each path once (a replaced file is
/// deleted and added), `E` (a file svn found already there, which IntelliJ leaves out) not at all.
fn shown_items(items: &[ide_vcs::UpdatedItem]) -> usize {
    items.iter().filter(|i| !i.action.starts_with('E')).map(|i| &i.path).collect::<std::collections::HashSet<_>>().len()
}

/// Gives each item under `root` its path in the repository (`/trunk/src/a.txt`), `root` being at
/// `root_path` (`/trunk`): its diffs read the repository, which still has a deleted file.
fn with_repo_paths(items: &mut [ide_vcs::UpdatedItem], root: &Path, root_path: &str) {
    for item in items {
        item.repo_path = item.path.strip_prefix(root).ok().map(|rel| {
            let rel: Vec<String> = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
            let base = root_path.trim_end_matches('/');
            if rel.is_empty() {
                if base.is_empty() { "/".to_owned() } else { base.to_owned() }
            } else {
                format!("{base}/{}", rel.join("/"))
            }
        });
    }
}

pub(crate) fn updated_items(output: &str) -> usize {
    output
        .lines()
        .filter(|line| match line.as_bytes() {
            [text, props, lock, tree, b' ', _, ..] => {
                b"ADUCGER ".contains(text)
                    && b"UCG ".contains(props)
                    && b" B".contains(lock)
                    && b" C".contains(tree)
                    && (*text != b' ' || *props != b' ' || *tree != b' ')
            }
            _ => false,
        })
        .count()
}

/// Options for Subversion Cleanup (`svn cleanup`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CleanupOptions {
    pub remove_unversioned: bool,
    pub remove_ignored: bool,
    pub include_externals: bool,
    pub vacuum_pristines: bool,
    /// Scope for `--remove-unversioned` / `--remove-ignored` (defaults to `self.root()`, never parent checkouts).
    pub target: Option<PathBuf>,
}

/// Options for Subversion Update Directory (`svn update`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UpdateOptions {
    pub revision: Option<String>,
    pub depth: Option<Depth>,
    pub set_depth: bool,
    pub ignore_externals: bool,
}

/// Summary counts and streamed output from `svn update`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UpdateResult {
    pub revision: Option<u64>,
    pub updated: u32,
    pub added: u32,
    pub deleted: u32,
    pub merged: u32,
    pub conflicted: u32,
    pub output: Vec<String>,
}

/// Working vs BASE comparison of a single Subversion property.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PropertyDiff {
    pub name: String,
    pub value: Option<String>,
    pub base_value: Option<String>,
}

fn parse_update_output(lines: Vec<String>) -> UpdateResult {
    let joined = lines.join("\n");
    let mut res = UpdateResult { revision: reached_revision(&joined), output: lines, ..UpdateResult::default() };
    for line in &res.output {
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

/// The revision `svn update` / `switch` / `checkout` reports reaching: `At revision 7.`, `Updated
/// to revision 7.`, `Checked out revision 7.`, and per target `Updated 'a' to r7.` An external's
/// block (`Fetching external item into …` to `External at revision 12.`) is its own repository's
/// revision, and a file name that holds "revision 9" is not a summary.
pub(crate) fn reached_revision(output: &str) -> Option<u64> {
    let mut in_external = false;
    output
        .lines()
        .filter_map(|line| {
            if external_start(line).is_some() {
                in_external = true;
                return None;
            }
            if external_end(line).is_some() {
                in_external = false;
                return None;
            }
            if in_external {
                return None;
            }
            let line = line.trim().strip_suffix('.')?;
            line.strip_prefix("At revision ")
                .or_else(|| line.strip_prefix("Updated to revision "))
                .or_else(|| line.strip_prefix("Checked out revision "))
                .or_else(|| line.strip_prefix("Updated '").and_then(|r| r.rsplit_once("' to r")).map(|(_, n)| n))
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

fn contains_nested_vcs(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name == ".git" || name == ".svn" {
            return true;
        }
        if entry.file_type().is_ok_and(|t| t.is_dir()) && contains_nested_vcs(&entry.path()) {
            return true;
        }
    }
    false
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
        self.update_counted(paths, revision, cancel).map(|(revision, _)| revision)
    }

    /// [`update`](Self::update), also returning how many files and folders it changed.
    pub fn update_counted(
        &self,
        paths: &[PathBuf],
        revision: Option<&str>,
        cancel: &CancellationToken,
    ) -> IdeResult<(u64, usize)> {
        self.update_reporting(paths, revision, cancel, &|_| {}).map(|(revision, summary)| (revision, summary.changed))
    }

    /// [`update_counted`](Self::update_counted), with each line svn prints (`Updating '.':`,
    /// `U    src/a.rs`, `Updated to revision 7.`) passed to `on_line` as it comes.
    pub fn update_reporting(
        &self,
        paths: &[PathBuf],
        revision: Option<&str>,
        cancel: &CancellationToken,
        on_line: &dyn Fn(String),
    ) -> IdeResult<(u64, ide_vcs::UpdateSummary)> {
        let from = self.current_repository().revision;
        let targets_of = self.paths_or_root(paths)?;
        // Update File / Update Directory: each target's own BASE (`svn info`, no server), which in
        // a mixed-revision working copy is not the root's. Update Info's "Before update" side.
        let bases: Vec<(PathBuf, u64)> = if paths.is_empty() {
            Vec::new()
        } else {
            let out = self.run(&[args(["info", "--xml", "--"]), targets(&targets_of)].concat())?;
            xml::info(&out)?.into_iter().filter_map(|i| Some((self.abs(&i.path), i.revision?))).collect()
        };
        let mut argv = args(["update", "--accept", "postpone", "-r", revision.unwrap_or("HEAD"), "--"]);
        argv.extend(targets(&targets_of));
        let out = String::from_utf8_lossy(&self.remote_streaming(&argv, Some(cancel), on_line)?).into_owned();
        let _ = self.refresh();
        let reached = reached_revision(&out)
            .ok_or_else(|| IdeError::internal(format!("unexpected `svn update` output: {out}")))?;
        let parsed = parse_update(&out, self.root());
        let externals: Vec<ide_vcs::ExternalUpdate> = parsed
            .externals
            .into_iter()
            .filter(|(_, items, _)| !items.is_empty())
            .map(|(root, mut items, reached)| {
                // The external's own repository location, read from its working copy (no server).
                let info = self.run(&[args(["info", "--xml", "--"]), vec![target(&root)]].concat()).ok();
                let repo = info.and_then(|out| xml::info(&out).ok()?.first().map(crate::workspace::repository));
                if let Some(repo) = repo {
                    with_repo_paths(&mut items, &root, &repo.path);
                }
                ide_vcs::ExternalUpdate { root, items, to_revision: reached.map(|r| r.to_string()) }
            })
            .collect();
        let mut items = parsed.items;
        with_repo_paths(&mut items, self.root(), &self.repository().path);
        for item in &mut items {
            // The innermost target holding it.
            let base = bases.iter().filter(|(t, _)| item.path.starts_with(t)).max_by_key(|(t, _)| t.as_os_str().len());
            item.from_revision = base.map(|(_, r)| *r).filter(|r| Some(*r) != from).map(|r| r.to_string());
        }
        let summary = ide_vcs::UpdateSummary {
            changed: shown_items(&items) + externals.iter().map(|e| shown_items(&e.items)).sum::<usize>(),
            items,
            from_revision: from.map(|r| r.to_string()),
            to_revision: Some(reached.to_string()),
            externals,
        };
        Ok((reached, summary))
    }

    /// `svn update` with IDEA Update Directory options (revision, depth, set-depth, ignore-externals)
    /// and streaming output.
    pub fn update_with_options(
        &self,
        paths: &[PathBuf],
        opts: &UpdateOptions,
        cancel: &CancellationToken,
        on_line: &dyn Fn(String),
    ) -> IdeResult<UpdateResult> {
        let rev = opts.revision.as_deref().map(str::trim).filter(|r| !r.is_empty()).unwrap_or("HEAD");
        if rev != "HEAD" && !rev.chars().all(|c| c.is_ascii_digit()) {
            return Err(IdeError::invalid("Revision must be HEAD or a positive number"));
        }
        let mut argv = args(["update", "--accept", "postpone", "-r", rev]);
        if let Some(depth) = opts.depth {
            let flag = if opts.set_depth { "--set-depth" } else { "--depth" };
            argv.extend(args([flag, depth.arg()]));
        }
        if opts.ignore_externals {
            argv.push("--ignore-externals".into());
        }
        argv.push("--".into());
        argv.extend(targets(&self.paths_or_root(paths)?));
        let collected = parking_lot::Mutex::new(Vec::new());
        let tee = |line: String| {
            on_line(line.clone());
            collected.lock().push(line);
        };
        self.remote_streaming(&argv, Some(cancel), &tee)?;
        let _ = self.refresh();
        let mut result = parse_update_output(collected.into_inner());
        // Each line already went to `on_line` (the console); the result keeps the first ones only.
        result.output.truncate(UPDATE_OUTPUT_LINES);
        Ok(result)
    }

    /// `svn cleanup`: finishes or rolls back an interrupted operation and releases its lock.
    pub fn cleanup(&self, cancel: &CancellationToken) -> IdeResult<()> {
        // The lock an interrupted operation leaves is the checkout's, wherever this folder is in it.
        self.remote(&[args(["cleanup"]), vec![target(self.wc_root())]].concat(), Some(cancel)).map(|_| ())
    }

    /// `svn cleanup` with optional scoped unversioned/ignored removal, externals, and pristine vacuuming.
    pub fn cleanup_with_options(&self, opts: &CleanupOptions, cancel: &CancellationToken) -> IdeResult<()> {
        let scope = opts.target.as_deref().unwrap_or(self.root());
        if opts.remove_unversioned || opts.remove_ignored {
            self.require_inside(&[scope.to_path_buf()])?;
        }
        self.exclusively(|| {
            let mut argv = args(["cleanup"]);
            if opts.include_externals {
                argv.push("--include-externals".into());
            }
            if opts.vacuum_pristines {
                argv.push("--vacuum-pristines".into());
            }
            argv.push(target(self.wc_root()));
            self.remote(&argv, Some(cancel))?;

            if !(opts.remove_unversioned || opts.remove_ignored) {
                return Ok(());
            }

            let scope_canon = ide_core::canonicalize(scope).unwrap_or_else(|_| scope.to_path_buf());
            let mut status = args(["status", "--no-ignore", "--xml"]);
            if !opts.include_externals {
                status.push("--ignore-externals".into());
            }
            status.extend(["--".into(), target(scope)]);
            let status_out = self.run(&status)?;
            let mut link_cache = self.link_cache();
            let mut targets_to_delete: Vec<PathBuf> = xml::status(&status_out)?
                .into_iter()
                .filter(|e| {
                    (opts.remove_unversioned && e.item == "unversioned") || (opts.remove_ignored && e.item == "ignored")
                })
                .filter_map(|e| {
                    let raw = PathBuf::from(&e.path);
                    let abs = if raw.is_absolute() { raw } else { self.root().join(&raw) };
                    // The folder's real path and the name: a link counts where it is, not where it
                    // points; what is behind one is not this working copy's.
                    let canon = match (abs.parent().map(ide_core::canonicalize), abs.file_name()) {
                        (Some(Ok(parent)), Some(name)) => parent.join(name),
                        _ => abs.clone(),
                    };
                    (link_cache.link_above(&abs).is_none() && canon != scope_canon && canon.starts_with(&scope_canon))
                        .then_some(abs)
                })
                .collect();
            // Sort longest-first so nested children are handled safely if both parent and child appear.
            targets_to_delete.sort_by_key(|p| std::cmp::Reverse(p.as_os_str().len()));
            for path in targets_to_delete {
                let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
                if meta.file_type().is_symlink() {
                    let _ = crate::backend::remove_link(&path);
                } else if meta.file_type().is_file() {
                    let _ = std::fs::remove_file(&path);
                } else if meta.file_type().is_dir() && !contains_nested_vcs(&path) {
                    let _ = std::fs::remove_dir_all(&path);
                }
            }
            Ok(())
        })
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

    /// Eligible unmerged revisions from `source_url` (`svn mergeinfo --show-revs eligible`),
    /// newest first, paginated in chunks of up to 200 entries.
    pub fn eligible_revisions(
        &self,
        source_url: &str,
        limit: usize,
        before_revision: Option<u64>,
        cancel: &CancellationToken,
    ) -> IdeResult<EligibleRevisionsPage> {
        let source_url = validate_merge_source(source_url)?;
        let mut argv = args(["mergeinfo", "--show-revs", "eligible"]);
        argv.push("--".into());
        argv.push(url_target(source_url));
        argv.push(self.root().into());
        let out = self.remote(&argv, Some(cancel))?;
        let mut revs: Vec<u64> = String::from_utf8_lossy(&out)
            .lines()
            // `r7*`: merged into a part of the target only (from a sparse checkout), so the rest of it
            // is still to be merged.
            .filter_map(|line| line.trim().trim_start_matches(['r', 'R']).trim_end_matches('*').parse::<u64>().ok())
            .filter(|&r| r > 0)
            .collect();
        revs.sort_unstable_by(|a, b| b.cmp(a));
        revs.dedup();
        let total = u32::try_from(revs.len()).unwrap_or(u32::MAX);
        let filtered: Vec<u64> = match before_revision {
            Some(before) => revs.into_iter().filter(|&r| r < before).collect(),
            None => revs,
        };
        if filtered.is_empty() {
            return Ok(EligibleRevisionsPage { items: Vec::new(), has_more: false, total });
        }
        let take_n = limit.clamp(1, 200);
        let has_more = filtered.len() > take_n;
        let page_revs: Vec<u64> = filtered.into_iter().take(take_n).collect();
        let wanted: std::collections::HashSet<u64> = page_revs.iter().copied().collect();
        let min_rev = *page_revs.last().unwrap();
        let max_rev = *page_revs.first().unwrap();
        let range = format!("{max_rev}:{min_rev}");
        let mut log_argv = args(["log", "--xml", "-r", &range, "--"]);
        log_argv.push(url_target(source_url));
        let log_out = self.remote(&log_argv, Some(cancel))?;
        let mut by_rev: std::collections::HashMap<u64, xml::LogEntry> =
            xml::log(&log_out)?.into_iter().filter(|e| wanted.contains(&e.revision)).map(|e| (e.revision, e)).collect();
        let items = page_revs
            .into_iter()
            .map(|rev| match by_rev.remove(&rev) {
                Some(entry) => EligibleRevision {
                    revision: rev,
                    author: entry.author,
                    time_ms: entry.time_ms,
                    message: entry.message,
                },
                None => EligibleRevision { revision: rev, author: String::new(), time_ms: 0.0, message: String::new() },
            })
            .collect();
        Ok(EligibleRevisionsPage { items, has_more, total })
    }

    /// Merges `opts.source_url` into the working copy with full IDEA Merge dialog options.
    pub fn merge_with_options(
        &self,
        opts: &MergeOptions,
        cancel: &CancellationToken,
        on_line: &dyn Fn(String),
    ) -> IdeResult<MergeResult> {
        let source_url = validate_merge_source(&opts.source_url)?;
        let mut argv = args(["merge", "--accept", "postpone"]);
        if let Some(depth) = opts.depth {
            argv.extend(args(["--depth", depth.arg()]));
        }
        if opts.dry_run {
            argv.push("--dry-run".into());
        }
        if opts.reintegrate {
            argv.push("--reintegrate".into());
        }
        if opts.record_only {
            argv.push("--record-only".into());
        }
        if opts.ignore_ancestry {
            argv.push("--ignore-ancestry".into());
        }
        if opts.force {
            argv.push("--force".into());
        }
        if let Some(ws) = opts.ignore_whitespace.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            match ws {
                "all" => argv.extend(args(["-x", "-w"])),
                "change" => argv.extend(args(["-x", "-b"])),
                "eol" => argv.extend(args(["-x", "--ignore-eol-style"])),
                other => return Err(IdeError::invalid(format!("unsupported whitespace mode: {other}"))),
            }
        }
        if let Some(revs) = opts.revisions.as_deref().map(str::trim).filter(|r| !r.is_empty()) {
            argv.extend(args(merge_revision_args(revs)?));
        }
        argv.push("--".into());
        argv.push(url_target(source_url));
        argv.push(self.root().into());
        let collected = parking_lot::Mutex::new(Vec::new());
        let tee = |line: String| {
            on_line(line.clone());
            collected.lock().push(line);
        };
        self.remote_streaming(&argv, Some(cancel), &tee)?;
        if !opts.dry_run {
            let _ = self.refresh();
        }
        Ok(parse_merge_output(collected.into_inner()))
    }

    /// Reverse-merges a single revision (`svn merge -c -REV`) from the working copy's own URL.
    pub fn revert_revision(
        &self,
        revision: u64,
        cancel: &CancellationToken,
        on_line: &dyn Fn(String),
    ) -> IdeResult<MergeResult> {
        if revision == 0 {
            return Err(IdeError::invalid("revision must be positive"));
        }
        let repo_url = self.current_repository().url;
        let change = format!("-{revision}");
        let mut argv = args(["merge", "--accept", "postpone", "-c", &change]);
        argv.push("--".into());
        argv.push(url_target(&repo_url));
        argv.push(self.root().into());
        let collected = parking_lot::Mutex::new(Vec::new());
        let tee = |line: String| {
            on_line(line.clone());
            collected.lock().push(line);
        };
        self.remote_streaming(&argv, Some(cancel), &tee)?;
        let _ = self.refresh();
        Ok(parse_merge_output(collected.into_inner()))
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

    fn configured_branch_config(&self, repo: &Repository) -> Option<crate::cli::BranchConfig> {
        let configs = self.svn.ctx.settings().branch_configurations;
        if configs.is_empty() {
            return None;
        }
        let root_key = normalize_key(&self.root().to_string_lossy());
        let url_key = normalize_key(&repo.url);
        let repo_root_key = normalize_key(&repo.root_url);
        for candidate in [root_key, url_key, repo_root_key] {
            if candidate.is_empty() {
                continue;
            }
            if let Some((_, cfg)) = configs.iter().find(|(k, _)| normalize_key(k) == candidate) {
                return Some(cfg.clone());
            }
        }
        None
    }

    fn resolve_layout(
        &self,
        repo: &Repository,
        override_cfg: Option<(&str, &[String])>,
    ) -> Option<ResolvedBranchLayout> {
        let cfg_pair = match override_cfg {
            Some((trunk, locs)) => Some((trunk.to_owned(), locs.to_vec())),
            None => self.configured_branch_config(repo).map(|c| (c.trunk_url, c.branch_locations)),
        };
        if let Some((raw_trunk, raw_locs)) = cfg_pair
            && (!raw_trunk.trim().is_empty() || raw_locs.iter().any(|l| !l.trim().is_empty()))
        {
            let trunk_url = Some(normalize_key(&raw_trunk)).filter(|s| !s.is_empty());
            let mut clean_locs = Vec::new();
            for loc in raw_locs {
                let norm = normalize_key(&loc);
                if !norm.is_empty() && !clean_locs.contains(&norm) {
                    clean_locs.push(norm);
                }
            }
            let locations: Vec<BranchLocationEntry> = clean_locs
                .iter()
                .map(|loc| BranchLocationEntry {
                    label: container_label(loc, &repo.root_url, &clean_locs),
                    url: loc.clone(),
                    is_tag: loc.ends_with("/tags") || loc.contains("/tags/"),
                })
                .collect();
            let repo_url = normalize_key(&repo.url);
            let mut current_line = None;
            let mut rest_encoded = String::new();
            if let Some(t) = &trunk_url {
                if repo_url == *t {
                    current_line = Some("trunk".to_owned());
                } else if let Some(rest) = repo_url.strip_prefix(&format!("{t}/")) {
                    current_line = Some("trunk".to_owned());
                    rest_encoded = format!("/{rest}");
                }
            }
            if current_line.is_none() {
                for loc in &locations {
                    if let Some(after) = repo_url.strip_prefix(&format!("{}/", loc.url)) {
                        let (seg, rest) = match after.split_once('/') {
                            Some((s, r)) => (s, format!("/{r}")),
                            None => (after, String::new()),
                        };
                        current_line = Some(format!("{}/{}", loc.label, unescape_url(seg)));
                        rest_encoded = rest;
                        break;
                    }
                }
            }
            let cache_key = format!("cfg|{}|{}", trunk_url.as_deref().unwrap_or(""), clean_locs.join("|"));
            return Some(ResolvedBranchLayout { cache_key, trunk_url, locations, current_line, rest_encoded });
        }

        let layout = Layout::of(&repo.path)?;
        // The layout's folder as svn printed it: unescaped (a project in `my project/`).
        let base = format!("{}{}", normalize_key(&repo.root_url), escape_path(&layout.base));
        Some(ResolvedBranchLayout {
            cache_key: format!("std|{base}"),
            trunk_url: Some(format!("{base}/trunk")),
            locations: vec![
                BranchLocationEntry { label: "branches".into(), url: format!("{base}/branches"), is_tag: false },
                BranchLocationEntry { label: "tags".into(), url: format!("{base}/tags"), is_tag: true },
            ],
            current_line: Some(layout.line),
            rest_encoded: escape_path(&layout.rest),
        })
    }

    /// Current line name (`trunk`, `branches/x`, `custom/x`) from shared per-root layout resolution.
    pub(crate) fn current_line_name(&self, repo: &Repository) -> Option<String> {
        self.resolve_layout(repo, None).and_then(|l| l.current_line)
    }

    /// The lines of development of the working copy's configured or standard layout (`trunk`,
    /// `branches/*`, `tags/*` or configured branch locations), the current one marked. Contacts the server.
    pub fn lines(&self, cancel: &CancellationToken) -> IdeResult<Vec<ide_vcs::Branch>> {
        let repository = self.current_repository();
        let Some(resolved) = self.resolve_layout(&repository, None) else { return Ok(Vec::new()) };
        // Listed again at most once a minute (the current one is marked afresh each time).
        if let Some((at, cache_key, lines)) = self.lines_cache.lock().as_ref()
            && *cache_key == resolved.cache_key
            && at.elapsed() < LINES_FRESH
        {
            return Ok(lines
                .iter()
                .map(|b| ide_vcs::Branch {
                    current: resolved.current_line.as_deref() == Some(b.name.as_str()),
                    ..b.clone()
                })
                .collect());
        }
        let mut lines = Vec::new();
        let make_line = |name: String, rev: Option<u64>, time_ms: f64| ide_vcs::Branch {
            current: resolved.current_line.as_deref() == Some(name.as_str()),
            name,
            remote: false,
            upstream: None,
            tracked_tip: None,
            ahead: 0,
            behind: 0,
            outgoing: None,
            last_commit_ms: time_ms,
            commit: rev.map(|r| r.to_string()).unwrap_or_default(),
        };
        let mut first_err: Option<IdeError> = None;
        if let Some(trunk_url) = resolved.trunk_url.as_deref() {
            match self.remote(&[args(["info", "--xml", "--"]), vec![url_target(trunk_url)]].concat(), Some(cancel)) {
                Ok(out) => {
                    if let Ok(infos) = xml::info(&out)
                        && let Some(entry) = infos.into_iter().find(|e| e.kind == "dir")
                    {
                        lines.push(make_line(
                            "trunk".into(),
                            entry.last_changed_rev.or(entry.revision),
                            entry.last_changed_date_ms,
                        ));
                    }
                }
                Err(e) if is_absent(&e) => {}
                Err(e) if first_err.is_none() => first_err = Some(e),
                Err(_) => {}
            }
        }
        let list =
            |url: &str| self.remote(&[args(["list", "--xml", "--"]), vec![url_target(url)]].concat(), Some(cancel));
        for loc in &resolved.locations {
            match list(&loc.url) {
                Ok(out) => {
                    for (_, entries) in xml::lists(&out)? {
                        for entry in entries.iter().filter(|e| e.kind == "dir") {
                            lines.push(make_line(
                                format!("{}/{}", loc.label, entry.name),
                                entry.revision,
                                entry.time_ms,
                            ));
                        }
                    }
                }
                Err(e) if is_absent(&e) => {}
                Err(e) if first_err.is_none() => first_err = Some(e),
                Err(_) => {}
            }
        }
        if lines.is_empty()
            && let Some(err) = first_err
        {
            return Err(err);
        }
        *self.lines_cache.lock() = Some((std::time::Instant::now(), resolved.cache_key, lines.clone()));
        Ok(lines)
    }

    /// The URL of line `line` (`trunk`, `branches/x`, or `<container>/x`) for this working copy:
    /// the same subfolder when it is one.
    pub fn line_url(&self, line: &str) -> IdeResult<String> {
        let repository = self.current_repository();
        let resolved = self
            .resolve_layout(&repository, None)
            .ok_or_else(|| IdeError::invalid("the working copy is not in a trunk / branches / tags layout"))?;
        let base = resolved.line_base_url(line)?;
        Ok(format!("{base}{}", resolved.rest_encoded))
    }

    /// `svn switch` to line `line` (`trunk`, `branches/x`, `tags/x`).
    pub fn switch_line(&self, line: &str, cancel: &CancellationToken) -> IdeResult<u64> {
        let url = self.line_url(line)?;
        self.switch(&url, None, cancel)
    }

    /// Create Branch or Tag: a server-side `svn copy` of the working copy's line at
    /// its newest revision to `line` (`branches/x`, `tags/x`, or `<container>/x`); returns the new revision.
    pub fn create_line(&self, line: &str, message: &str, cancel: &CancellationToken) -> IdeResult<u64> {
        // A new line: the list is read again next time.
        *self.lines_cache.lock() = None;
        let repository = self.current_repository();
        let resolved = self
            .resolve_layout(&repository, None)
            .ok_or_else(|| IdeError::invalid("the working copy is not in a trunk / branches / tags layout"))?;
        let current_line = resolved
            .current_line
            .as_deref()
            .ok_or_else(|| IdeError::invalid("the working copy is not in trunk or a configured branch/tag location"))?;
        // `.` and `..` would name another folder; `trunk` or the current line cannot be created again.
        if line == "trunk" || line == current_line || line.split('/').any(|s| matches!(s, "" | "." | "..")) {
            return Err(IdeError::invalid(format!("{line} is not a new branch or tag")));
        }
        let source = resolved.line_base_url(current_line)?;
        let to = resolved.line_base_url(line)?;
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

    /// Working copy vs `BASE` properties of `path`. Newly scheduled items have an empty `BASE`.
    pub fn properties_diff(&self, path: &Path) -> IdeResult<Vec<PropertyDiff>> {
        let working: std::collections::BTreeMap<String, String> = self.properties(path)?.into_iter().collect();
        let base: std::collections::BTreeMap<String, String> =
            match self.run(&[args(["proplist", "-v", "--xml", "-r", "BASE"]), vec![target(path)]].concat()) {
                Ok(out) => xml::properties(&out)?.into_iter().collect(),
                Err(_) => std::collections::BTreeMap::new(),
            };
        let mut names: std::collections::BTreeSet<String> = working.keys().cloned().collect();
        names.extend(base.keys().cloned());
        Ok(names
            .into_iter()
            .map(|name| PropertyDiff { value: working.get(&name).cloned(), base_value: base.get(&name).cloned(), name })
            .collect())
    }

    /// Sets property `name` of `path` to `value`, or deletes it with `None`.
    pub fn set_property(&self, path: &Path, name: &str, value: Option<&str>) -> IdeResult<()> {
        self.set_property_recursive(path, name, value, false)
    }

    /// Sets or deletes property `name` of `path`, optionally recursively (`-R`).
    pub fn set_property_recursive(
        &self,
        path: &Path,
        name: &str,
        value: Option<&str>,
        recursive: bool,
    ) -> IdeResult<()> {
        self.require_inside(&[path.to_path_buf()])?;
        match value {
            None => {
                let mut argv = args(["propdel"]);
                if recursive {
                    argv.push("-R".into());
                }
                argv.extend(args(["--", name]));
                argv.push(target(path));
                self.run(&argv).map(|_| ())
            }
            Some(value) => {
                let mut file = tempfile::NamedTempFile::new()?;
                file.write_all(value.as_bytes())?;
                file.flush()?;
                let mut argv = args(["propset"]);
                // `--encoding` applies to svn's own text properties only; others keep the bytes as written.
                if name.starts_with("svn:") {
                    argv.extend(args(["--encoding", "UTF-8"]));
                }
                if recursive {
                    argv.push("-R".into());
                }
                argv.push("-F".into());
                argv.push(file.path().into());
                argv.extend(args(["--", name]));
                argv.push(target(path));
                self.run(&argv).map(|_| ())
            }
        }
    }

    /// Repository URL of `path` (`svn info --xml`).
    pub fn url_of(&self, path: &Path) -> IdeResult<String> {
        self.require_inside(&[path.to_path_buf()])?;
        let out = self.run(&[args(["info", "--xml"]), vec![target(path)]].concat())?;
        xml::info(&out)?
            .into_iter()
            .next()
            .map(|info| info.url)
            .filter(|url| !url.is_empty())
            .ok_or_else(|| IdeError::invalid("Selected path is not under Subversion control"))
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
        Self::checkout_with_options(url, revision, dest, depth, false, false, ctx, cancel, on_line)
    }

    /// [`checkout_reporting`](Self::checkout_reporting) with `ignore_externals` and revision validation.
    /// `force` (`--force`, as IntelliJ's checkout passes): unversioned files already in `dest`
    /// become part of the working copy instead of failing the checkout.
    #[allow(clippy::too_many_arguments)]
    pub fn checkout_with_options(
        url: &str,
        revision: Option<&str>,
        dest: &Path,
        depth: Depth,
        ignore_externals: bool,
        force: bool,
        ctx: Arc<SvnContext>,
        cancel: &CancellationToken,
        on_line: &dyn Fn(String),
    ) -> IdeResult<WorkingCopy> {
        let url = validate_url(url)?;
        let rev = validate_revision(revision)?;
        // svn runs in the parent: a relative `dest` would be taken from there a second time.
        let dest = &std::path::absolute(dest)?;
        let parent = dest.parent().filter(|p| p.is_dir()).unwrap_or(Path::new("."));
        let svn = Svn::new(ctx.clone(), parent)?;
        let mut argv = args(["checkout", "--depth", depth.arg(), "-r", rev]);
        if ignore_externals {
            argv.push("--ignore-externals".into());
        }
        if force {
            argv.push("--force".into());
        }
        argv.push("--".into());
        argv.push(url_at_revision(url, rev));
        argv.push(dest.as_os_str().to_owned());
        svn.run_streaming(&argv, REMOTE, Some(cancel), Some(on_line))?;
        WorkingCopy::discover(dest, ctx)?
            .ok_or_else(|| IdeError::internal(format!("no working copy at {}", dest.display())))
    }

    /// Lists incoming repository updates for the working copy (`svn status -u --xml`).
    pub fn incoming(&self, cancel: &CancellationToken) -> IdeResult<Vec<IncomingChange>> {
        let argv = [args(["status", "-u", "--xml", "--"]), vec![target(self.root())]].concat();
        let out = self.remote(&argv, Some(cancel))?;
        let (entries, against_rev) = xml::status_with_against(&out)?;
        let mut min_base_rev = None::<u64>;
        let mut items: Vec<IncomingChange> = entries
            .into_iter()
            .filter_map(|e| {
                let raw_path = PathBuf::from(&e.path);
                let abs = if raw_path.is_absolute() { raw_path } else { self.root().join(&raw_path) };
                let rel_path = self.rel(&abs);
                let item_changed = e.repos_item.as_deref().is_some_and(|s| s != "none" && s != "normal");
                let props_changed = e.repos_props.as_deref().is_some_and(|s| s != "none" && s != "normal");
                let has_lock = e.repos_lock.is_some();
                if !item_changed && !props_changed && !has_lock {
                    return None;
                }
                // `svn status -u` marks the root folder itself as `modified` whenever any descendant bumped revisions;
                // only report the root if it has a property change or lock of its own.
                if rel_path.is_empty() && !props_changed && !has_lock {
                    return None;
                }
                if e.repos_revision.is_none()
                    && let Some(rev) = e.revision
                {
                    min_base_rev = Some(min_base_rev.map_or(rev, |m| m.min(rev)));
                }
                let has_local_change = (e.item != "none" && e.item != "normal" && e.item != "unversioned")
                    || (e.props != "none" && e.props != "normal");
                Some(IncomingChange {
                    path: abs.display().to_string(),
                    rel_path,
                    item: e.repos_item.unwrap_or_else(|| "none".into()),
                    props: e.repos_props.unwrap_or_else(|| "none".into()),
                    revision: e.repos_revision,
                    author: e.repos_author,
                    time_ms: e.repos_time_ms,
                    has_local_change,
                    locked_by: e.repos_lock.map(|l| l.owner).filter(|o| !o.is_empty()),
                })
            })
            .collect();
        // `svn status -u --xml` omits `<commit>` inside `<repos-status>` in SVN 1.15; resolve the
        // latest server revision/author/time per incoming item from a single `svn log -v` range query.
        if items.iter().any(|i| i.revision.is_none())
            && let Some(head_rev) = against_rev
        {
            let repo = self.current_repository();
            let base_rev = min_base_rev.or(repo.revision).unwrap_or(0);
            let start_rev = base_rev.saturating_add(1).min(head_rev);
            let rev_range = format!("{head_rev}:{start_rev}");
            let pegged_url = format!("{}@{head_rev}", normalize_key(&repo.url));
            let log_argv = [
                args(["log", "--xml", "-v", "-r", &rev_range, "--limit", "100", "--"]),
                vec![OsString::from(pegged_url)],
            ]
            .concat();
            if let Ok(log_out) = self.remote(&log_argv, Some(cancel))
                && let Ok(log_entries) = xml::log(&log_out)
            {
                let repo_prefix = if repo.path == "/" { "" } else { repo.path.trim_end_matches('/') };
                for item in items.iter_mut().filter(|i| i.revision.is_none()) {
                    let expected = if item.rel_path.is_empty() {
                        if repo_prefix.is_empty() { "/".to_owned() } else { repo_prefix.to_owned() }
                    } else {
                        format!("{repo_prefix}/{}", item.rel_path)
                    };
                    if let Some(entry) = log_entries.iter().find(|entry| {
                        entry.paths.iter().any(|p| {
                            let p_trimmed = p.path.trim_end_matches('/');
                            p.path == expected
                                || (!p_trimmed.is_empty() && expected.starts_with(&format!("{p_trimmed}/")))
                        })
                    }) {
                        item.revision = Some(entry.revision);
                        item.author = entry.author.clone();
                        item.time_ms = entry.time_ms;
                    }
                }
            }
        }
        items.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        Ok(items)
    }

    fn working_copy_info_at(
        &self,
        path: &Path,
        is_switched: bool,
        shared_format: Option<&str>,
    ) -> IdeResult<WorkingCopyInfo> {
        let out = self.run(&[args(["info", "--xml", "--"]), vec![target(path)]].concat())?;
        let info = xml::info(&out)?
            .into_iter()
            .next()
            .ok_or_else(|| IdeError::internal("missing `svn info` entry for working copy"))?;
        let format = info
            .wc_format
            .or_else(|| shared_format.map(str::to_owned))
            .or_else(|| {
                let out =
                    self.run(&[args(["info", "--show-item", "wc-format", "--"]), vec![target(path)]].concat()).ok()?;
                let s = String::from_utf8_lossy(&out).trim().to_owned();
                (!s.is_empty()).then_some(s)
            })
            .or_else(|| read_wc_format(self.wc_root()));
        Ok(WorkingCopyInfo {
            root: path.display().to_string(),
            url: info.url,
            repository_root: info.repository_root,
            uuid: info.repository_uuid,
            revision: info.revision,
            last_changed_rev: info.last_changed_rev,
            last_changed_author: info.last_changed_author,
            last_changed_time_ms: info.last_changed_date_ms,
            depth: info.depth,
            format,
            is_wc_root: path == self.wc_root(),
            is_switched,
        })
    }

    /// The revisions the server has for this working copy and it does not, newest first, with
    /// their files: IntelliJ's Incoming changes. `svn status -u` names the files and folders that
    /// are out of date, each at its own BASE (after a commit only the committed files move on, so a
    /// working copy has mixed revisions); a revision counts when it changed one of them after its
    /// BASE. At most [`REVISIONS_LIMIT`] revisions, the newest.
    pub fn incoming_revisions(&self, cancel: &CancellationToken) -> IdeResult<Vec<IncomingRevision>> {
        let argv = [args(["status", "-u", "--xml", "--"]), vec![target(self.root())]].concat();
        let (entries, head) = xml::status_with_against(&self.remote(&argv, Some(cancel))?)?;
        let head = head.ok_or_else(|| IdeError::internal("unexpected `svn status -u` output: no HEAD revision"))?;
        let root = self.root();
        let root_base = self.current_repository().revision.unwrap_or(0);
        let abs = |p: &str| {
            let path = PathBuf::from(p);
            if path.is_absolute() { path } else { root.join(path) }
        };
        // Folders switched to another URL: IntelliJ's mapping lists each as a location of its own
        // (`NestedCopyType.switched`), and so does Incoming, from that URL's log.
        let mut switched: Vec<PathBuf> =
            entries.iter().filter(|e| e.switched).map(|e| abs(&e.path)).filter(|p| p != root).collect();
        switched.sort();
        switched.dedup();
        // The location a path belongs to: its innermost switched folder, or the root (`None`).
        let owner = |path: &Path| switched.iter().filter(|s| path.starts_with(s)).max_by_key(|s| s.as_os_str().len());
        // (path, its BASE, a remote add / delete / replace that takes what is below it along)
        let stale: Vec<(PathBuf, u64, bool)> = entries
            .iter()
            .filter_map(|e| {
                let item = e.repos_item.as_deref().filter(|s| *s != "none" && *s != "normal");
                let props = e.repos_props.as_deref().is_some_and(|s| s != "none" && s != "normal");
                if item.is_none() && !props {
                    return None;
                }
                let path = abs(&e.path);
                // svn marks a location's folder `modified` whenever anything below it is newer:
                // only a property change of its own is the folder's.
                if (path == root || switched.contains(&path)) && !props {
                    return None;
                }
                let whole = matches!(item, Some("added" | "deleted" | "replaced"));
                Some((path, e.revision.unwrap_or(root_base), whole))
            })
            .collect();
        let mut out: Vec<IncomingRevision> = Vec::new();
        for location in std::iter::once(None).chain(switched.iter().map(Some)) {
            let mine: Vec<&(PathBuf, u64, bool)> = stale.iter().filter(|(p, ..)| owner(p) == location).collect();
            let Some(from) = mine.iter().map(|(_, base, _)| *base).min() else { continue };
            let found = match location {
                None => self.newest_revisions(from + 1, head, REVISIONS_LIMIT, cancel)?,
                Some(folder) => {
                    let out = self.run(&[args(["info", "--xml", "--"]), vec![target(folder)]].concat())?;
                    let Some(info) = xml::info(&out)?.into_iter().next() else { continue };
                    let repo = crate::workspace::repository(&info);
                    self.log_of(&repo.url, &repo.path, folder, from + 1, head, REVISIONS_LIMIT, cancel)?
                }
            };
            for mut r in found {
                // A path of this location's log that is in another location is that one's.
                let counts = r.paths.iter().filter_map(|p| p.local.as_deref()).any(|local| {
                    owner(local) == location
                        && mine.iter().any(|(path, base, whole)| {
                            *base < r.revision && (local == path || (*whole && local.starts_with(path)))
                        })
                });
                if !counts {
                    continue;
                }
                match out.iter_mut().find(|o| o.revision == r.revision) {
                    // One revision committed to the trunk and a branch: one row, both its files.
                    Some(same) => {
                        r.paths.retain(|p| !same.paths.contains(p));
                        same.paths.append(&mut r.paths);
                    }
                    None => out.push(r),
                }
            }
        }
        out.sort_by_key(|a| std::cmp::Reverse(a.revision));
        Ok(out)
    }

    /// The revisions `from` to `to` committed to the working copy's URL, newest first, with their
    /// files (`svn log -v`): Incoming, and Update Info grouped by changelist. At most
    /// [`REVISIONS_LIMIT`], the newest.
    pub fn revisions_between(
        &self,
        from: u64,
        to: u64,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<IncomingRevision>> {
        if from > to {
            return Ok(Vec::new());
        }
        self.newest_revisions(from, to, REVISIONS_LIMIT, cancel)
    }

    /// [`revisions_between`](Self::revisions_between), at most `limit` of them: the newest.
    pub fn newest_revisions(
        &self,
        from: u64,
        to: u64,
        limit: u64,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<IncomingRevision>> {
        let repo = self.current_repository();
        self.log_of(&repo.url, &repo.path, self.root(), from, to, limit, cancel)
    }

    /// The files of `revisions` of `source_url` (`svn log -v`), newest first, each also given as
    /// its place in this working copy: what a merge from `source_url` changes of it (IntelliJ's
    /// To Be Merged details and its local changes intersection check).
    pub fn source_revisions(
        &self,
        source_url: &str,
        revisions: &[u64],
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<IncomingRevision>> {
        self.source_revisions_per_call(source_url, revisions, SOURCE_REVISIONS_PER_CALL, cancel)
    }

    /// [`source_revisions`](Self::source_revisions), at most `per_call` revisions to one svn call.
    pub fn source_revisions_per_call(
        &self,
        source_url: &str,
        revisions: &[u64],
        per_call: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<IncomingRevision>> {
        let source_url = validate_merge_source(source_url)?;
        let repository = self.current_repository();
        let rest = source_url.strip_prefix(repository.root_url.trim_end_matches('/')).unwrap_or_default();
        let repo_path = if rest.is_empty() { "/".to_owned() } else { unescape_url(rest) };
        let mut wanted = revisions.to_vec();
        wanted.sort_unstable();
        wanted.dedup();
        let mut found = Vec::new();
        // Only the revisions asked for (`-r N` for each), a bounded number per call: a pick of r100
        // and r5000 does not read what lies between them.
        for chunk in wanted.chunks(per_call.max(1)) {
            let mut argv = args(["log", "--xml", "-v"]);
            for revision in chunk {
                argv.extend(args(["-r", &revision.to_string()]));
            }
            argv.push("--".into());
            argv.push(url_target(source_url));
            let entries = xml::log(&self.remote(&argv, Some(cancel))?)?;
            found.extend(incoming_revisions(entries, &repo_path, self.root()));
        }
        found.sort_by_key(|r| std::cmp::Reverse(r.revision));
        Ok(found)
    }

    /// The newest `limit` revisions `from` to `to` of `url` (at `repo_path` in the repository),
    /// with their files; a file under `repo_path` is also given as its place under `local_root`.
    #[allow(clippy::too_many_arguments)]
    fn log_of(
        &self,
        url: &str,
        repo_path: &str,
        local_root: &Path,
        from: u64,
        to: u64,
        limit: u64,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<IncomingRevision>> {
        if from > to || limit == 0 {
            return Ok(Vec::new());
        }
        // Newest first, so the limit keeps the newest.
        let range = format!("{to}:{from}");
        let limit = limit.to_string();
        let argv =
            [args(["log", "--xml", "-v", "-r", &range, "--limit", &limit, "--"]), vec![url_target(url)]].concat();
        let entries = xml::log(&self.remote(&argv, Some(cancel))?)?;
        let mut out = incoming_revisions(entries, repo_path, local_root);
        out.sort_by_key(|a| std::cmp::Reverse(a.revision));
        Ok(out)
    }

    /// The working copy formats the configured svn writes, oldest first (IntelliJ's Change Format
    /// choices): `1.8`, and `1.15` from svn 1.15 on.
    pub fn supported_formats(&self) -> Vec<String> {
        match self.context().version() {
            Ok(version) if version >= (1, 15) => vec!["1.8".to_owned(), "1.15".to_owned()],
            Ok(_) => vec!["1.8".to_owned()],
            Err(_) => Vec::new(),
        }
    }

    /// Working Copies Information › Format › Change: `svn upgrade` of the working copy at `path`
    /// to the format `version`, one [`supported_formats`](Self::supported_formats) names. Only the
    /// checkout's own root: svn upgrades a whole checkout, and a format cannot go back, so a
    /// project inside a larger checkout does not upgrade the folders around it.
    pub fn upgrade(&self, path: &Path, version: &str, cancel: &CancellationToken) -> IdeResult<()> {
        if path != self.root() || self.root() != self.wc_root() {
            return Err(IdeError::invalid(format!(
                "{} is not the root of its working copy ({}); only a working copy root can change its format",
                path.display(),
                self.wc_root().display()
            )));
        }
        if !self.supported_formats().iter().any(|f| f == version) {
            return Err(IdeError::invalid(format!("this svn cannot write the working copy format {version}")));
        }
        let mut argv = args(["upgrade"]);
        // `--compatible-version` came with 1.15; before it, `svn upgrade` writes 1.8's format.
        if self.context().version().is_ok_and(|v| v >= (1, 15)) {
            argv.extend(args(["--compatible-version", version]));
        }
        argv.push("--".into());
        argv.push(target(path));
        self.remote(&argv, Some(cancel))?;
        let _ = self.refresh();
        Ok(())
    }

    pub fn working_copy_info(&self) -> IdeResult<WorkingCopyInfo> {
        self.working_copy_info_for(self.root())
    }

    /// Reads structured working copy metadata for `path` inside this checkout, marking `is_switched`
    /// when `path` is switched relative to the checkout root.
    pub fn working_copy_info_for(&self, path: &Path) -> IdeResult<WorkingCopyInfo> {
        let path = self.resolve_wc_target(Some(path))?;
        let is_switched = self.wc_root() != path.as_path()
            && self
                .run(&[args(["status", "--depth", "empty", "--xml", "--"]), vec![target(&path)]].concat())
                .ok()
                .and_then(|raw| xml::status(&raw).ok())
                .is_some_and(|entries| entries.iter().any(|e| e.switched));
        self.working_copy_info_at(&path, is_switched, None)
    }

    /// Reads metadata for this working copy root plus any switched descendant subtrees within it.
    /// The working copy and its switched folders (Working Copies Information). The switched ones
    /// come from the Changes view's last status when the working copy is unchanged since, else
    /// from a scan `cancel` stops.
    pub fn working_copy_infos(&self, cancel: &CancellationToken) -> IdeResult<Vec<WorkingCopyInfo>> {
        let root_info = self.working_copy_info()?;
        let shared_format = root_info.format.clone();
        let mut out = vec![root_info];
        let mut switched_paths: Vec<PathBuf> = self
            .switched_paths(cancel)?
            .into_iter()
            .map(|p| ide_core::canonicalize(&p).unwrap_or(p))
            .filter(|p| p != self.root() && p.starts_with(self.root()))
            .collect();
        switched_paths.sort();
        switched_paths.dedup();
        // Omit descendants whose parent switched folder is already reported.
        let mut top_switched: Vec<PathBuf> = Vec::new();
        for path in switched_paths {
            if !top_switched.iter().any(|kept| path.starts_with(kept)) {
                top_switched.push(path);
            }
        }
        for path in top_switched {
            if let Ok(info) = self.working_copy_info_at(&path, true, shared_format.as_deref()) {
                out.push(info);
            }
        }
        Ok(out)
    }

    /// Resolves trunk and branch/tag folders from explicit configuration or shared per-root layout
    /// and lists their subdirectories (`svn list --xml`).
    pub fn branch_layout(
        &self,
        configured: Option<(&str, &[String])>,
        cancel: &CancellationToken,
    ) -> IdeResult<BranchLayout> {
        let repo = self.current_repository();
        let (trunk_url, locations) = match self.resolve_layout(&repo, configured) {
            Some(resolved) => (resolved.trunk_url, resolved.locations),
            None => {
                let root_url = normalize_key(&repo.root_url);
                let all_locs = vec![format!("{root_url}/branches"), format!("{root_url}/tags")];
                let locations = all_locs
                    .iter()
                    .map(|loc| BranchLocationEntry {
                        label: container_label(loc, &repo.root_url, &all_locs),
                        url: loc.clone(),
                        is_tag: loc.ends_with("/tags"),
                    })
                    .collect();
                (Some(format!("{root_url}/trunk")), locations)
            }
        };
        let branch_locations: Vec<String> = locations.iter().map(|l| l.url.clone()).collect();

        let mut branches = Vec::new();
        for loc in &locations {
            let Ok(out) =
                self.remote(&[args(["list", "--xml", "--"]), vec![url_target(&loc.url)]].concat(), Some(cancel))
            else {
                // Standard locations like `tags` may not exist yet in every repository.
                continue;
            };
            let kind = if loc.is_tag { "tag" } else { "branch" };
            for (_, entries) in xml::lists(&out)? {
                for entry in entries.into_iter().filter(|e| e.kind == "dir") {
                    branches.push(BranchEntry {
                        url: format!("{}/{}", loc.url, escape_path(&entry.name)),
                        name: entry.name,
                        kind: kind.into(),
                        revision: entry.revision,
                        time_ms: entry.time_ms,
                    });
                }
            }
        }

        Ok(BranchLayout {
            current_url: repo.url,
            repository_root: repo.root_url,
            trunk_url,
            branch_locations,
            branches,
        })
    }

    fn resolve_wc_target(&self, local_path: Option<&Path>) -> IdeResult<PathBuf> {
        let Some(path) = local_path else {
            return Ok(self.root().to_path_buf());
        };
        let joined = if path.is_absolute() { path.to_path_buf() } else { self.root().join(path) };
        let resolved = ide_core::canonicalize(&joined).unwrap_or_else(|_| crate::workspace::normalize(&joined));
        if !resolved.starts_with(self.root()) {
            return Err(IdeError::invalid("selected path is outside this Subversion working copy"));
        }
        Ok(resolved)
    }

    /// Summarized differences between the selected working-copy item (or the whole working copy)
    /// and its counterpart under `target_url`.
    pub fn compare_with_url(
        &self,
        target_url: &str,
        local_path: Option<&Path>,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<BranchCompareEntry>> {
        let target_url = validate_url(target_url)?;
        let target_base = normalize_key(target_url);
        let selected = self.resolve_wc_target(local_path)?;
        let rel_selected = self.rel(&selected);
        let counterpart_url = if rel_selected.is_empty() {
            target_base.clone()
        } else {
            format!("{target_base}/{}", escape_path(&rel_selected))
        };
        let out = self.remote(
            &[
                args(["diff", "--summarize", "--xml"]),
                vec![format!("--old={}", url_target(&counterpart_url).to_string_lossy()).into()],
                vec![format!("--new={}", target(&selected).to_string_lossy()).into()],
            ]
            .concat(),
            Some(cancel),
        )?;
        let wc_root_slash = normalize_key(&self.root().to_string_lossy());
        let selected_slash = normalize_key(&selected.to_string_lossy());
        let prefix_target = format!("{target_base}/");
        let prefix_counterpart = format!("{}/", normalize_key(&counterpart_url));
        let prefix_wc = format!("{wc_root_slash}/");
        let prefix_selected = format!("{selected_slash}/");
        let mut entries: Vec<BranchCompareEntry> = xml::summarize(&out)?
            .into_iter()
            .filter(|s| s.item != "none" || s.props != "none")
            .map(|s| {
                let raw = normalize_key(&s.path);
                let rel = if raw == counterpart_url || raw == selected_slash {
                    if rel_selected.is_empty() { raw } else { rel_selected.clone() }
                } else if let Some(rest) = raw.strip_prefix(&prefix_target) {
                    unescape_url(rest)
                } else if let Some(rest) = raw.strip_prefix(&prefix_counterpart) {
                    let sub = unescape_url(rest);
                    if rel_selected.is_empty() { sub } else { format!("{rel_selected}/{sub}") }
                } else if let Some(rest) = raw.strip_prefix(&prefix_wc) {
                    rest.to_owned()
                } else if let Some(rest) = raw.strip_prefix(&prefix_selected) {
                    if rel_selected.is_empty() { rest.to_owned() } else { format!("{rel_selected}/{rest}") }
                } else {
                    let clean = raw.trim_start_matches('/');
                    if !rel_selected.is_empty()
                        && clean != rel_selected
                        && !clean.starts_with(&format!("{rel_selected}/"))
                        && !clean.contains("://")
                    {
                        format!("{rel_selected}/{clean}")
                    } else {
                        clean.to_owned()
                    }
                };
                BranchCompareEntry {
                    path: rel.trim_start_matches('/').to_owned(),
                    item: s.item,
                    props: s.props,
                    kind: s.kind,
                }
            })
            .filter(|s| !s.path.is_empty())
            .collect();
        entries.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(entries)
    }

    /// Switches the working copy (or `target_path` subtree inside it) to an arbitrary repository `url`
    /// with optional revision, sticky depth, and `--ignore-ancestry`.
    pub fn switch_with_options(
        &self,
        url: &str,
        revision: Option<&str>,
        depth: Option<Depth>,
        ignore_ancestry: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<u64>> {
        self.switch_path_with_options(None, url, revision, depth, ignore_ancestry, cancel)
    }

    /// Switches `target_path` inside the working copy (or `self.root()` when `None`) to `url`.
    pub fn switch_path_with_options(
        &self,
        target_path: Option<&Path>,
        url: &str,
        revision: Option<&str>,
        depth: Option<Depth>,
        ignore_ancestry: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<u64>> {
        let url = validate_url(url)?;
        let rev = validate_revision(revision)?;
        let wc_target = self.resolve_wc_target(target_path)?;
        let mut argv = args(["switch", "--accept", "postpone", "-r", rev]);
        if let Some(d) = depth {
            argv.extend(args(["--set-depth", d.arg()]));
        }
        if ignore_ancestry {
            argv.push("--ignore-ancestry".into());
        }
        argv.push("--".into());
        argv.push(url_target(url));
        // `switch` takes its working-copy path as written: no peg revision.
        argv.push(wc_target.as_os_str().to_owned());
        let out = String::from_utf8_lossy(&self.remote(&argv, Some(cancel))?).into_owned();
        self.refresh()?;
        Ok(reached_revision(&out))
    }
}

/// Incoming remote change returned by [`WorkingCopy::incoming`].
#[derive(Clone, Debug, PartialEq)]
pub struct IncomingChange {
    pub path: String,
    pub rel_path: String,
    pub item: String,
    pub props: String,
    pub revision: Option<u64>,
    pub author: String,
    pub time_ms: f64,
    pub has_local_change: bool,
    pub locked_by: Option<String>,
}

/// A revision committed after a working copy's BASE (IntelliJ's Incoming changes): its files
/// as repository paths, and where they are in the working copy.
#[derive(Clone, Debug, PartialEq)]
pub struct IncomingRevision {
    pub revision: u64,
    pub author: String,
    pub time_ms: f64,
    pub message: String,
    pub paths: Vec<IncomingPath>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct IncomingPath {
    /// `A`, `D`, `M` or `R`.
    pub action: String,
    /// Repository path: `/trunk/a.txt`.
    pub path: String,
    /// The file in the working copy, for a path under the working copy's URL.
    pub local: Option<PathBuf>,
    /// `file`, `dir`, or empty from old servers.
    pub kind: String,
    /// The path and revision it was copied from (`svn copy`, or the new half of a move).
    pub copy_from: Option<(String, u64)>,
}

/// Working copy metadata returned by [`WorkingCopy::working_copy_info`].
#[derive(Clone, Debug, PartialEq)]
pub struct WorkingCopyInfo {
    pub root: String,
    pub url: String,
    pub repository_root: String,
    pub uuid: String,
    pub revision: Option<u64>,
    pub last_changed_rev: Option<u64>,
    pub last_changed_author: String,
    pub last_changed_time_ms: f64,
    pub depth: String,
    pub format: Option<String>,
    pub is_switched: bool,
    /// `root` is the root of its working copy, not a switched folder in it.
    pub is_wc_root: bool,
}

/// One discovered branch or tag folder returned inside [`BranchLayout`].
#[derive(Clone, Debug, PartialEq)]
pub struct BranchEntry {
    pub name: String,
    pub url: String,
    pub kind: String,
    pub revision: Option<u64>,
    pub time_ms: f64,
}

/// Repository trunk and branch/tag layout returned by [`WorkingCopy::branch_layout`].
#[derive(Clone, Debug, PartialEq)]
pub struct BranchLayout {
    pub current_url: String,
    pub repository_root: String,
    pub trunk_url: Option<String>,
    pub branch_locations: Vec<String>,
    pub branches: Vec<BranchEntry>,
}

/// One summarized entry returned by [`WorkingCopy::compare_with_url`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BranchCompareEntry {
    pub path: String,
    pub item: String,
    pub props: String,
    pub kind: String,
}

/// An entry returned by [`list_url`] for the Subversion Repository Browser.
#[derive(Clone, Debug, PartialEq)]
pub struct RemoteEntry {
    pub name: String,
    pub kind: String,
    pub size: Option<u64>,
    pub revision: Option<u64>,
    pub author: String,
    pub time_ms: f64,
}

const MAX_REMOTE_PREVIEW_BYTES: usize = 4 * 1024 * 1024;
const REMOTE_SUMMARY_MAX_BYTES: usize = 200;

fn validate_url(url: &str) -> IdeResult<&str> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || !trimmed.contains("://") {
        return Err(IdeError::invalid("Enter a valid Subversion repository URL"));
    }
    Ok(trimmed)
}

fn validate_revision(revision: Option<&str>) -> IdeResult<&str> {
    let Some(raw) = revision.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok("HEAD");
    };
    if raw.eq_ignore_ascii_case("HEAD") {
        return Ok("HEAD");
    }
    if raw.chars().all(|c| c.is_ascii_digit()) {
        return Ok(raw);
    }
    if raw.starts_with('{')
        && raw.ends_with('}')
        && raw.len() >= 12
        && raw[1..raw.len() - 1].bytes().all(|b| b.is_ascii_digit() || matches!(b, b'-' | b':' | b'T' | b' ' | b'Z'))
    {
        return Ok(raw);
    }
    Err(IdeError::invalid("Revision must be HEAD, a number, or {YYYY-MM-DD}"))
}

/// The commit message of a command that changes the repository itself, in a file. Commands name
/// its encoding (`--encoding UTF-8`): svn otherwise reads it in the system's (the ANSI code page
/// on Windows) or the configured `log-encoding`, and commits other characters.
fn write_message_file(message: &str, fallback: &str) -> IdeResult<tempfile::NamedTempFile> {
    let mut file = tempfile::NamedTempFile::new()?;
    let text = if message.trim().is_empty() { fallback } else { message };
    file.write_all(text.as_bytes())?;
    file.flush()?;
    Ok(file)
}

fn resolve_export_dest(dest: &Path) -> IdeResult<PathBuf> {
    Ok(if dest.is_absolute() { dest.to_path_buf() } else { std::env::current_dir()?.join(dest) })
}

fn url_at_revision(url: &str, rev: &str) -> OsString {
    if rev.eq_ignore_ascii_case("HEAD") {
        url_target(url)
    } else {
        OsString::from(format!("{}@{rev}", url.trim_end_matches('@')))
    }
}

fn truncate_summary(summary: &str, max_bytes: usize) -> String {
    if summary.len() <= max_bytes {
        return summary.to_owned();
    }
    let end = summary.floor_char_boundary(max_bytes);
    format!("{}…", &summary[..end])
}

/// The root URL of the repository `url` is in (`svn info --show-item repos-root-url`).
pub fn repository_root_url(url: &str, ctx: Arc<SvnContext>, cancel: &CancellationToken) -> IdeResult<String> {
    let url = validate_url(url)?;
    let svn = Svn::new(ctx, &std::env::temp_dir())?;
    let argv = [args(["info", "--show-item", "repos-root-url", "--"]), vec![url_target(url)]].concat();
    let out = svn.run(&argv, REMOTE, Some(cancel))?;
    let root = String::from_utf8_lossy(&out).trim().to_owned();
    if root.is_empty() {
        return Err(IdeError::internal(format!("no repository root for {url}")));
    }
    Ok(root)
}

/// Lists direct child entries of a remote repository URL (`svn list --xml`).
pub fn list_url(
    url: &str,
    revision: Option<&str>,
    ctx: Arc<SvnContext>,
    cancel: &CancellationToken,
) -> IdeResult<Vec<RemoteEntry>> {
    let url = validate_url(url)?;
    let rev = validate_revision(revision)?;
    let svn = Svn::new(ctx, &std::env::temp_dir())?;
    let mut argv = args(["list", "--xml"]);
    if rev != "HEAD" {
        argv.extend(args(["-r", rev]));
    }
    argv.push("--".into());
    argv.push(url_at_revision(url, rev));
    let out = svn.run(&argv, REMOTE, Some(cancel))?;
    let mut entries: Vec<RemoteEntry> = xml::lists(&out)?
        .into_iter()
        .flat_map(|(_, items)| items)
        .map(|item| RemoteEntry {
            name: item.name,
            kind: item.kind,
            size: item.size,
            revision: item.revision,
            author: item.author,
            time_ms: item.time_ms,
        })
        .collect();
    entries.sort_by(|a, b| {
        let dir_ord = (b.kind == "dir").cmp(&(a.kind == "dir"));
        dir_ord.then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())).then_with(|| a.name.cmp(&b.name))
    });
    Ok(entries)
}

/// Fetches recent commit history entries for a remote repository URL (`svn log --xml`).
pub fn remote_log(
    url: &str,
    revision: Option<&str>,
    limit: usize,
    ctx: Arc<SvnContext>,
    cancel: &CancellationToken,
) -> IdeResult<Vec<ide_vcs::Commit>> {
    let url = validate_url(url)?;
    let rev = validate_revision(revision)?;
    let bounded = limit.clamp(1, 500).to_string();
    let svn = Svn::new(ctx, &std::env::temp_dir())?;
    let mut argv = args(["log", "--xml", "--limit", &bounded]);
    let range = format!("{rev}:1");
    if rev != "HEAD" {
        argv.extend(args(["-r", &range]));
    }
    argv.push("--".into());
    argv.push(url_at_revision(url, rev));
    let out = svn.run(&argv, REMOTE, Some(cancel))?;
    let log = xml::log(&out)?;
    Ok(log
        .iter()
        .enumerate()
        .map(|(i, entry)| {
            let older = log.get(i + 1).map(|next| next.revision);
            let mut commit = WorkingCopy::commit_of(entry, older);
            commit.summary = truncate_summary(&commit.summary, REMOTE_SUMMARY_MAX_BYTES);
            commit
        })
        .collect())
}

/// Reads the text contents of a remote Subversion file URL (`svn cat`, max 4 MiB).
pub fn cat_url(
    url: &str,
    revision: Option<&str>,
    ctx: Arc<SvnContext>,
    cancel: &CancellationToken,
) -> IdeResult<String> {
    let url = validate_url(url)?;
    let rev = validate_revision(revision)?;
    let svn = Svn::new(ctx, &std::env::temp_dir())?;
    let target_arg = url_at_revision(url, rev);
    let mut list_argv = args(["list", "--xml"]);
    if rev != "HEAD" {
        list_argv.extend(args(["-r", rev]));
    }
    list_argv.push("--".into());
    list_argv.push(target_arg.clone());
    if let Ok(list_out) = svn.run(&list_argv, REMOTE, Some(cancel))
        && let Ok(lists) = xml::lists(&list_out)
        && let Some(size) = lists.into_iter().flat_map(|(_, items)| items).find_map(|entry| entry.size)
        && size > MAX_REMOTE_PREVIEW_BYTES as u64
    {
        return Err(IdeError::invalid("Remote file exceeds 4 MiB preview limit"));
    }
    let mut argv = args(["cat"]);
    if rev != "HEAD" {
        argv.extend(args(["-r", rev]));
    }
    argv.push("--".into());
    argv.push(target_arg);
    let bytes = svn.run(&argv, REMOTE, Some(cancel))?;
    if bytes.len() > MAX_REMOTE_PREVIEW_BYTES {
        return Err(IdeError::invalid("Remote file exceeds 4 MiB preview limit"));
    }
    if bytes.contains(&0) {
        return Err(IdeError::invalid("Binary file cannot be previewed as text"));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Exports an unversioned tree from a repository URL or working copy path into `dest`.
#[allow(clippy::too_many_arguments)]
pub fn export_url(
    source: &str,
    dest: &Path,
    revision: Option<&str>,
    depth: Depth,
    ignore_externals: bool,
    overwrite: bool,
    ctx: Arc<SvnContext>,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<()> {
    let trimmed = source.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err(IdeError::invalid("Enter a Subversion URL or working copy path to export"));
    }
    let rev = validate_revision(revision)?;
    let abs_dest = resolve_export_dest(dest)?;
    let parent = abs_dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| IdeError::invalid("Select a valid export destination path"))?;
    std::fs::create_dir_all(parent)?;
    let svn = Svn::new(ctx, parent)?;
    let mut argv = args(["export"]);
    if overwrite {
        argv.push("--force".into());
    }
    argv.extend(args(["--depth", depth.arg()]));
    if ignore_externals {
        argv.push("--ignore-externals".into());
    }
    if rev != "HEAD" {
        argv.extend(args(["-r", rev]));
    }
    argv.push("--".into());
    argv.push(if trimmed.contains("://") { url_at_revision(trimmed, rev) } else { target(Path::new(trimmed)) });
    argv.push(abs_dest.as_os_str().to_owned());
    svn.run_streaming(&argv, REMOTE, Some(cancel), Some(on_line))?;
    Ok(())
}

/// Creates a directory at a remote repository URL (`svn mkdir --parents`).
pub fn remote_mkdir(
    url: &str,
    message: &str,
    ctx: Arc<SvnContext>,
    cancel: &CancellationToken,
) -> IdeResult<Option<u64>> {
    let url = validate_url(url)?;
    let msg_file = write_message_file(message, "Create directory")?;
    let svn = Svn::new(ctx, &std::env::temp_dir())?;
    let mut argv = args(["mkdir", "--parents", "--encoding", "UTF-8", "-F"]);
    argv.push(msg_file.path().into());
    argv.push("--".into());
    argv.push(url_target(url));
    let out = svn.run(&argv, REMOTE, Some(cancel))?;
    Ok(committed_revision(&String::from_utf8_lossy(&out)))
}

/// Copies a remote URL to another remote URL (`svn copy --parents`, e.g., creating a branch or tag).
pub fn remote_copy(
    source_url: &str,
    dest_url: &str,
    revision: Option<&str>,
    message: &str,
    ctx: Arc<SvnContext>,
    cancel: &CancellationToken,
) -> IdeResult<Option<u64>> {
    let source_url = validate_url(source_url)?;
    let dest_url = validate_url(dest_url)?;
    let rev = validate_revision(revision)?;
    let msg_file = write_message_file(message, "Copy")?;
    let svn = Svn::new(ctx, &std::env::temp_dir())?;
    let mut argv = args(["copy", "--parents"]);
    if rev != "HEAD" {
        argv.extend(args(["-r", rev]));
    }
    argv.extend(args(["--encoding", "UTF-8", "-F"]));
    argv.push(msg_file.path().into());
    argv.push("--".into());
    argv.push(url_at_revision(source_url, rev));
    argv.push(url_target(dest_url));
    let out = svn.run(&argv, REMOTE, Some(cancel))?;
    Ok(committed_revision(&String::from_utf8_lossy(&out)))
}

/// Deletes a remote URL (`svn delete`).
pub fn remote_delete(
    url: &str,
    message: &str,
    ctx: Arc<SvnContext>,
    cancel: &CancellationToken,
) -> IdeResult<Option<u64>> {
    let url = validate_url(url)?;
    let msg_file = write_message_file(message, "Delete")?;
    let svn = Svn::new(ctx, &std::env::temp_dir())?;
    let mut argv = args(["delete", "--encoding", "UTF-8", "-F"]);
    argv.push(msg_file.path().into());
    argv.push("--".into());
    argv.push(url_target(url));
    let out = svn.run(&argv, REMOTE, Some(cancel))?;
    Ok(committed_revision(&String::from_utf8_lossy(&out)))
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

struct BranchLocationEntry {
    label: String,
    url: String,
    is_tag: bool,
}

struct ResolvedBranchLayout {
    cache_key: String,
    trunk_url: Option<String>,
    locations: Vec<BranchLocationEntry>,
    current_line: Option<String>,
    rest_encoded: String,
}

impl ResolvedBranchLayout {
    fn line_base_url(&self, line: &str) -> IdeResult<String> {
        if line == "trunk" {
            return self.trunk_url.clone().ok_or_else(|| IdeError::invalid("no Subversion trunk URL is configured"));
        }
        for loc in &self.locations {
            let prefix = format!("{}/", loc.label);
            if let Some(name) = line.strip_prefix(&prefix)
                && !name.trim().is_empty()
            {
                return Ok(format!("{}/{}", loc.url, escape_path(name)));
            }
        }
        Err(IdeError::invalid(format!("{line} is not trunk or a configured branch/tag location")))
    }
}

fn normalize_key(s: &str) -> String {
    let s = s.trim().replace('\\', "/");
    let min = if s.starts_with("file:///") {
        8
    } else if let Some(pos) = s.find("://") {
        pos + 3
    } else if s.starts_with('/') {
        1
    } else {
        0
    };
    let mut end = s.len();
    while end > min && s.as_bytes()[end - 1] == b'/' {
        end -= 1;
    }
    s[..end].to_owned()
}

fn container_label(loc: &str, root_url: &str, all_locs: &[String]) -> String {
    let norm_loc = normalize_key(loc);
    let norm_root = normalize_key(root_url);
    let last = norm_loc.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or("branches");
    let duplicates = all_locs.iter().filter(|other| normalize_key(other).rsplit('/').next() == Some(last)).count();
    if duplicates <= 1 {
        return last.to_owned();
    }
    norm_loc
        .strip_prefix(&norm_root)
        .map(|s| s.trim_start_matches('/').to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| last.to_owned())
}

/// A repository path (as svn prints it, unescaped) for a URL: `/branches/a%20b` names the
/// folder `a%20b`, so `%`, spaces and non-ASCII bytes are escaped; `/` separates.
pub(crate) fn escape_path(path: &str) -> String {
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

fn read_wc_format(wc_root: &Path) -> Option<String> {
    let svn_dir = wc_root.join(".svn");
    if let Ok(mut file) = std::fs::File::open(svn_dir.join("wc.db")) {
        let mut header = [0u8; 64];
        if file.read_exact(&mut header).is_ok() && &header[..16] == b"SQLite format 3\0" {
            let version = u32::from_be_bytes([header[60], header[61], header[62], header[63]]);
            if version > 0 {
                return Some(version.to_string());
            }
        }
    }
    let raw = std::fs::read_to_string(svn_dir.join("format")).ok()?;
    let line = raw.lines().next()?.trim();
    (!line.is_empty()).then(|| line.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn actions(items: &[ide_vcs::UpdatedItem]) -> Vec<(String, String)> {
        items.iter().map(|i| (i.path.display().to_string(), i.action.clone())).collect()
    }

    /// Review of #8212, H8: svn 1.15's output with an external at a newer revision than the
    /// working copy, and a file name holding a quote.
    #[test]
    fn an_external_at_a_newer_revision_is_not_the_working_copys() {
        let out = "Updating '/w/wc':\nSkipped '/w/wc/don't.txt' -- Node remains in conflict\n\nFetching external item into '/w/wc/ext':\nExternal at revision 12.\n\nAt revision 4.\nSummary of conflicts:\n  Skipped paths: 1\n";
        assert_eq!(reached_revision(out), Some(4));
        let parsed = parse_update(out, Path::new("/w/wc"));
        assert_eq!(actions(&parsed.items), [("/w/wc/don't.txt".to_owned(), "skipped".to_owned())]);
        assert_eq!(parsed.externals, [(PathBuf::from("/w/wc/ext"), Vec::new(), Some(12))]);
    }

    /// H8: an external's files are its own, at its own revision, not the working copy's.
    #[test]
    fn an_externals_files_are_kept_apart() {
        let out = "Updating '/w/wc':\nU    /w/wc/a.txt\n\nFetching external item into '/w/wc/ext':\nU    /w/wc/ext/ext_file.txt\nUpdated external to revision 3.\n\nUpdated to revision 5.\n";
        assert_eq!(reached_revision(out), Some(5));
        let parsed = parse_update(out, Path::new("/w/wc"));
        assert_eq!(actions(&parsed.items), [("/w/wc/a.txt".to_owned(), "U   ".to_owned())]);
        let (root, items, reached) = &parsed.externals[0];
        assert_eq!(
            (root.as_path(), actions(items), *reached),
            (Path::new("/w/wc/ext"), vec![("/w/wc/ext/ext_file.txt".to_owned(), "U   ".to_owned())], Some(3))
        );
    }

    /// H8, M4: quotes and spaces of a name are kept; a name holding "revision 9" is no summary.
    #[test]
    fn names_with_quotes_spaces_and_revision_words() {
        let out = "Restored '/w/o'connor/it's.txt'\nSkipped missing target: '/w/a b'\nU    /w/ lead.txt\nU    /w/trail.txt \nU    /w/see revision 999\nE    /w/existed.txt\nU     \nAt revision 4.\n";
        assert_eq!(reached_revision(out), Some(4));
        assert_eq!(
            actions(&parse_update(out, Path::new("/w")).items),
            [
                ("/w/o'connor/it's.txt", "restored"),
                ("/w/a b", "skipped"),
                ("/w/ lead.txt", "U   "),
                ("/w/trail.txt ", "U   "),
                ("/w/see revision 999", "U   "),
                ("/w/existed.txt", "E   "),
            ]
            .map(|(p, a)| (p.to_owned(), a.to_owned()))
        );
    }

    /// M2, M11: property and tree conflicts, merges and updated properties keep their columns;
    /// Update Info counts what it shows (all but `E`).
    #[test]
    fn conflicts_and_counts() {
        let out = " C   /w/props.txt\n   C /w/tree.txt\nCC   /w/both.txt\nGU   /w/gu.txt\nE    /w/e.txt\nD    /w/r.txt\nA    /w/r.txt\nUpdated to revision 3.\n";
        let items = parse_update(out, Path::new("/w")).items;
        assert_eq!(
            items.iter().map(|i| i.action.as_str()).collect::<Vec<_>>(),
            [" C  ", "   C", "CC  ", "GU  ", "E   ", "D   ", "A   "]
        );
        assert_eq!(shown_items(&items), 5, "r.txt replaced is one");
    }

    #[test]
    fn repository_paths_of_updated_items() {
        let mut items = parse_update("U    /w/src/a.txt\nU    /w\nAt revision 2.\n", Path::new("/w")).items;
        with_repo_paths(&mut items, Path::new("/w"), "/trunk");
        assert_eq!(
            items.iter().map(|i| i.repo_path.as_deref()).collect::<Vec<_>>(),
            [Some("/trunk/src/a.txt"), Some("/trunk")]
        );
    }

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
    fn counts_updated_items() {
        let out = "Updating '.':\nU    a.txt\nA    src\nA    src/c.txt\n U   b.txt\n   C d.txt\n  B  e.txt\nD    old\nUpdated to revision 7.\nSummary of conflicts:\n  Tree conflicts: 1\n";
        assert_eq!(updated_items(out), 6);
        assert_eq!(updated_items("Updating '.':\nAt revision 6.\n"), 0);
        assert_eq!(updated_items("Updating 'a.txt':\nRestored 'a.txt'\nAt revision 6.\n"), 0);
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

    #[test]
    fn parses_merge_action_lines_and_revision_specs() {
        assert_eq!(parse_svn_action_line("--- Merging r2 into '.':"), None);
        assert_eq!(parse_svn_action_line("Updated external to revision 90."), None);
        assert_eq!(parse_svn_action_line("U    src/main.rs"), Some((b'U', b' ', b' ')));
        assert_eq!(parse_svn_action_line("A    src/added.rs"), Some((b'A', b' ', b' ')));
        assert_eq!(parse_svn_action_line("D    src/gone.rs"), Some((b'D', b' ', b' ')));
        assert_eq!(parse_svn_action_line("C    src/conflict.rs"), Some((b'C', b' ', b' ')));
        assert_eq!(parse_svn_action_line("   C src/tree.rs"), Some((b' ', b' ', b'C')));

        let res = parse_merge_output(vec![
            "--- Merging r4 through r5 into '.':".into(),
            "U    src/main.rs".into(),
            "A    src/added.rs".into(),
            " D   src/gone.rs".into(),
            "G    src/merged.rs".into(),
            "C    src/conflict.rs".into(),
            "Summary of conflicts:".into(),
            "  Text conflicts: 1".into(),
        ]);
        assert_eq!((res.updated, res.added, res.deleted, res.conflicted), (2, 1, 0, 1));

        assert_eq!(merge_revision_args("100:120").unwrap(), vec!["-r", "100:120"]);
        assert_eq!(merge_revision_args("120:100").unwrap(), vec!["-r", "120:100"]);
        assert_eq!(merge_revision_args("r105, -c 108").unwrap(), vec!["-c", "105", "-c", "108"]);
        assert!(merge_revision_args("abc").is_err());
        assert!(merge_revision_args(" , ").is_err());
    }

    #[test]
    fn reads_wc_format_from_sqlite_header_and_legacy_file() {
        let dir = tempfile::tempdir().unwrap();
        let svn = dir.path().join(".svn");
        std::fs::create_dir_all(&svn).unwrap();
        assert_eq!(read_wc_format(dir.path()), None);

        std::fs::write(svn.join("format"), "10\n").unwrap();
        assert_eq!(read_wc_format(dir.path()).as_deref(), Some("10"));

        let mut header = [0u8; 64];
        header[..16].copy_from_slice(b"SQLite format 3\0");
        header[60..64].copy_from_slice(&31u32.to_be_bytes());
        std::fs::write(svn.join("wc.db"), header).unwrap();
        assert_eq!(read_wc_format(dir.path()).as_deref(), Some("31"));

        std::fs::write(svn.join("wc.db"), b"not sqlite").unwrap();
        assert_eq!(read_wc_format(dir.path()).as_deref(), Some("10"));
    }

    #[test]
    fn resolves_relative_export_destination_before_parent() {
        let cwd = std::env::current_dir().unwrap();
        let resolved = resolve_export_dest(Path::new("nested/export-dir")).unwrap();
        assert_eq!(resolved, cwd.join("nested/export-dir"));
        assert_eq!(resolved.parent(), Some(cwd.join("nested").as_path()));
    }
}
