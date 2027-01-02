//! The `--xml` output of `svn status`, `info`, `log`, `blame`, `diff
//! --summarize` and `proplist`, read into a small element tree and then into
//! the records below.

use ide_core::{IdeError, IdeResult};
use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, XmlVersion};
use std::path::Path;

/// One element: its attributes, text and child elements.
#[derive(Debug, Default)]
pub(crate) struct Node {
    pub name: String,
    pub attrs: Vec<(String, String)>,
    pub text: String,
    pub children: Vec<Node>,
}

impl Node {
    pub fn attr(&self, key: &str) -> Option<&str> {
        self.attrs.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }

    pub fn child(&self, name: &str) -> Option<&Node> {
        self.children.iter().find(|c| c.name == name)
    }

    pub fn all<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Node> {
        self.children.iter().filter(move |c| c.name == name)
    }

    /// Text of the first child `name`; empty when there is none.
    pub fn text_of(&self, name: &str) -> &str {
        self.child(name).map(|c| c.text.as_str()).unwrap_or_default()
    }
}

/// The document element of `xml`.
pub(crate) fn parse(xml: &[u8]) -> IdeResult<Node> {
    let xml = std::str::from_utf8(xml).map_err(|e| IdeError::internal(format!("svn printed invalid UTF-8: {e}")))?;
    let invalid = |e: quick_xml::Error| IdeError::internal(format!("unreadable svn XML: {e}"));
    let mut reader = Reader::from_str(xml);
    let mut stack: Vec<Node> = vec![Node::default()];
    loop {
        match reader.read_event().map_err(invalid)? {
            Event::Start(e) => stack.push(element(&e)?),
            Event::Empty(e) => {
                let node = element(&e)?;
                stack.last_mut().expect("the document node").children.push(node);
            }
            Event::End(_) => {
                let node = stack.pop().expect("an open element");
                let Some(parent) = stack.last_mut() else { return Err(IdeError::internal("unbalanced svn XML")) };
                parent.children.push(node);
            }
            Event::Text(t) => push_text(&mut stack, &t.xml10_content()),
            Event::CData(t) => push_text(&mut stack, &t),
            Event::GeneralRef(r) => {
                let resolved = match r.resolve_char_ref().map_err(invalid)? {
                    Some(c) => c.to_string(),
                    None => quick_xml::escape::resolve_predefined_entity(&r).unwrap_or_default().to_owned(),
                };
                push_text(&mut stack, &resolved);
            }
            Event::Eof => break,
            _ => {}
        }
    }
    let document = stack.pop().filter(|_| stack.is_empty()).ok_or_else(|| IdeError::internal("truncated svn XML"))?;
    document.children.into_iter().next().ok_or_else(|| IdeError::internal("empty svn XML"))
}

fn push_text(stack: &mut [Node], text: &str) {
    if let Some(node) = stack.last_mut() {
        node.text.push_str(text);
    }
}

fn element(e: &BytesStart) -> IdeResult<Node> {
    let mut node = Node { name: e.name().as_ref().to_owned(), ..Node::default() };
    for attr in e.attributes() {
        let attr = attr.map_err(|e| IdeError::internal(format!("unreadable svn XML attribute: {e}")))?;
        let value = attr
            .normalized_value(XmlVersion::Implicit1_0)
            .map_err(|e| IdeError::internal(format!("unreadable svn XML: {e}")))?;
        node.attrs.push((attr.key.as_ref().to_owned(), value.into_owned()));
    }
    Ok(node)
}

/// A lock on a file (`<lock>` of status or info).
#[derive(Clone, Debug, PartialEq)]
pub struct Lock {
    pub owner: String,
    pub comment: String,
    pub created_ms: Option<f64>,
}

/// One entry of `svn status --xml`.
#[derive(Clone, Debug, PartialEq)]
pub struct StatusEntry {
    /// As svn printed it: relative to the command's directory, or absolute for absolute targets.
    pub path: String,
    /// `added`, `conflicted`, `deleted`, `external`, `ignored`, `incomplete`,
    /// `missing`, `modified`, `none`, `normal`, `obstructed`, `replaced`, `unversioned`.
    pub item: String,
    /// `none`, `normal`, `modified` or `conflicted`.
    pub props: String,
    pub tree_conflicted: bool,
    /// Scheduled with history (a copy or the destination of a move).
    pub copied: bool,
    /// Switched to another URL than its folder's (`svn switch` of a subtree; `S`).
    pub switched: bool,
    /// The other half of a move. svn prints it relative to the command's target;
    /// [`WorkingCopy::entries`](crate::WorkingCopy::entries) makes it absolute.
    pub moved_from: Option<String>,
    pub moved_to: Option<String>,
    /// The revision of the base, absent for added items.
    pub revision: Option<u64>,
    /// This working copy holds a lock (`svn lock`).
    pub lock: Option<Lock>,
    /// The changelist (`svn changelist`) it belongs to.
    pub changelist: Option<String>,
    /// Remote status from `svn status -u --xml` (`<repos-status>`).
    pub repos_item: Option<String>,
    pub repos_props: Option<String>,
    pub repos_revision: Option<u64>,
    pub repos_author: String,
    pub repos_time_ms: f64,
    pub repos_lock: Option<Lock>,
}

impl StatusEntry {
    /// An unversioned path svn does not list itself (inside an unversioned folder).
    pub(crate) fn unversioned(path: String) -> Self {
        StatusEntry {
            path,
            item: "unversioned".into(),
            props: "none".into(),
            tree_conflicted: false,
            copied: false,
            switched: false,
            moved_from: None,
            moved_to: None,
            revision: None,
            lock: None,
            changelist: None,
            repos_item: None,
            repos_props: None,
            repos_revision: None,
            repos_author: String::new(),
            repos_time_ms: 0.0,
            repos_lock: None,
        }
    }
}

pub(crate) fn status(xml: &[u8]) -> IdeResult<Vec<StatusEntry>> {
    Ok(status_with_against(xml)?.0)
}

pub(crate) fn status_with_against(xml: &[u8]) -> IdeResult<(Vec<StatusEntry>, Option<u64>)> {
    let root = parse(xml)?;
    let mut out = Vec::new();
    let targets: Vec<&str> =
        root.children.iter().filter(|g| g.name == "target").map(|g| g.attr("path").unwrap_or_default()).collect();
    let mut against_revision = None;
    for group in &root.children {
        let changelist = (group.name == "changelist").then(|| group.attr("name").unwrap_or_default().to_owned());
        if group.name == "target"
            && let Some(rev) = group.child("against").and_then(|a| a.attr("revision")).and_then(|r| r.parse().ok())
        {
            against_revision = Some(rev);
        }
        for entry in group.all("entry") {
            let Some(wc) = entry.child("wc-status") else { continue };
            let path = entry.attr("path").unwrap_or_default();
            // `moved-from="../a.txt"` is relative to the target the entry was listed for: its
            // own group's, or for an entry in a `<changelist>` (listed after every target) the
            // target it is, else the nearest one above it.
            let target = match group.name.as_str() {
                "target" => group.attr("path").unwrap_or_default(),
                _ => targets
                    .iter()
                    .copied()
                    .filter(|t| Path::new(path).starts_with(t))
                    .max_by_key(|t| t.len())
                    .or(targets.last().copied())
                    .unwrap_or_default(),
            };
            let moved = |p: Option<&str>| {
                p.map(|p| if Path::new(p).is_absolute() { p.to_owned() } else { format!("{target}/{p}") })
            };
            let repos = entry.child("repos-status");
            let repos_commit = repos.and_then(|r| r.child("commit"));
            out.push(StatusEntry {
                path: path.to_owned(),
                item: wc.attr("item").unwrap_or_default().to_owned(),
                props: wc.attr("props").unwrap_or("none").to_owned(),
                tree_conflicted: wc.attr("tree-conflicted") == Some("true"),
                copied: wc.attr("copied") == Some("true"),
                switched: wc.attr("switched") == Some("true"),
                moved_from: moved(wc.attr("moved-from")),
                moved_to: moved(wc.attr("moved-to")),
                revision: wc.attr("revision").and_then(|r| r.parse().ok()),
                lock: wc.child("lock").map(lock),
                changelist: changelist.clone(),
                repos_item: repos.and_then(|r| r.attr("item")).map(str::to_owned),
                repos_props: repos.and_then(|r| r.attr("props")).map(str::to_owned),
                repos_revision: repos_commit
                    .and_then(|c| c.attr("revision").and_then(|r| r.parse().ok()))
                    .or_else(|| repos.and_then(|r| r.attr("revision").and_then(|rev| rev.parse().ok()))),
                repos_author: repos_commit.map(|c| c.text_of("author").to_owned()).unwrap_or_default(),
                repos_time_ms: repos_commit.and_then(|c| time_ms(c.text_of("date"))).unwrap_or(0.0),
                repos_lock: repos.and_then(|r| r.child("lock")).map(lock),
            });
        }
    }
    Ok((out, against_revision))
}

fn lock(node: &Node) -> Lock {
    Lock {
        owner: node.text_of("owner").to_owned(),
        comment: node.text_of("comment").to_owned(),
        created_ms: time_ms(node.text_of("created")),
    }
}

/// One side of a conflict in the repository (`<version side="source-left">`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConflictVersion {
    pub revision: Option<u64>,
    /// `trunk/a.txt`: the path below the repository root.
    pub path: String,
    /// `file`, `dir` or `none` (absent on that side).
    pub kind: String,
}

/// A `<conflict>` or `<tree-conflict>` of `svn info --xml`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Conflict {
    /// `text`, `property` or `tree`.
    pub kind: String,
    /// `update`, `switch` or `merge`.
    pub operation: String,
    /// Text conflicts: the common base (`.rOLD`, `.merge-left.rN`), the user's file (`.mine`,
    /// `.working`) and the incoming one (`.rNEW`, `.merge-right.rN`).
    pub base_file: Option<String>,
    pub mine_file: Option<String>,
    pub theirs_file: Option<String>,
    /// Property conflicts: the `.prej` file describing them.
    pub prop_file: Option<String>,
    /// Tree conflicts: the victim's kind, what was done locally (`edit`, `delete`, `missing`…)
    /// and what came in (`edit`, `delete`, `add`, `replace`).
    pub node_kind: String,
    pub reason: String,
    pub action: String,
    pub left: Option<ConflictVersion>,
    pub right: Option<ConflictVersion>,
}

/// `svn info --xml` of one target.
#[derive(Clone, Debug, PartialEq)]
pub struct Info {
    pub path: String,
    /// `file` or `dir`.
    pub kind: String,
    pub revision: Option<u64>,
    pub url: String,
    /// `^/trunk`: the URL below the repository root.
    pub relative_url: String,
    pub repository_root: String,
    pub repository_uuid: String,
    pub wc_root: Option<String>,
    /// `add`, `delete`, `normal`, `replace`.
    pub schedule: String,
    /// The SHA-1 of the pristine copy (`.svn/pristine/<first two>/<sha1>.svn-base`).
    pub checksum: Option<String>,
    pub wc_format: Option<String>,
    pub last_changed_rev: Option<u64>,
    pub last_changed_author: String,
    pub last_changed_date_ms: f64,
    /// Files svn left next to a conflict (`a.txt.mine`, `a.txt.r3`, `a.txt.prej`…), as absolute paths.
    pub conflict_files: Vec<String>,
    pub conflicts: Vec<Conflict>,
    pub lock: Option<Lock>,
    /// `infinity`, `immediates`, `files`, `empty`: how much of the folder the working copy holds.
    pub depth: String,
    /// The oldest svn release that reads this working copy (`1.8`); svn 1.15 and later tell it.
    pub format: Option<String>,
    /// When this path last changed.
    pub last_changed_ms: f64,
}

pub(crate) fn info(xml: &[u8]) -> IdeResult<Vec<Info>> {
    let root = parse(xml)?;
    Ok(root
        .all("entry")
        .map(|entry| {
            let wc = entry.child("wc-info");
            let repository = entry.child("repository");
            let commit = entry.child("commit");
            let conflicts: Vec<Conflict> = entry
                .children
                .iter()
                .filter(|c| c.name == "conflict" || c.name == "tree-conflict")
                .map(|c| {
                    let file = |name: &str| Some(c.text_of(name).to_owned()).filter(|f| !f.is_empty());
                    let version = |side: &str| {
                        c.all("version").find(|v| v.attr("side") == Some(side)).map(|v| ConflictVersion {
                            revision: v.attr("revision").and_then(|r| r.parse().ok()),
                            path: v.attr("path-in-repos").unwrap_or_default().to_owned(),
                            kind: v.attr("kind").unwrap_or_default().to_owned(),
                        })
                    };
                    Conflict {
                        kind: if c.name == "tree-conflict" { "tree" } else { c.attr("type").unwrap_or("text") }
                            .to_owned(),
                        operation: c.attr("operation").unwrap_or_default().to_owned(),
                        base_file: file("prev-base-file"),
                        mine_file: file("prev-wc-file"),
                        theirs_file: file("cur-base-file"),
                        prop_file: file("prop-file"),
                        node_kind: c.attr("kind").unwrap_or_default().to_owned(),
                        reason: c.attr("reason").unwrap_or_default().to_owned(),
                        action: c.attr("action").unwrap_or_default().to_owned(),
                        left: version("source-left"),
                        right: version("source-right"),
                    }
                })
                .collect();
            let mut conflict_files: Vec<String> = Vec::new();
            for c in &conflicts {
                for file in [&c.base_file, &c.mine_file, &c.theirs_file, &c.prop_file].into_iter().flatten() {
                    if !conflict_files.contains(file) {
                        conflict_files.push(file.clone());
                    }
                }
            }
            Info {
                path: entry.attr("path").unwrap_or_default().to_owned(),
                kind: entry.attr("kind").unwrap_or_default().to_owned(),
                revision: entry.attr("revision").and_then(|r| r.parse().ok()),
                url: entry.text_of("url").to_owned(),
                relative_url: entry.text_of("relative-url").to_owned(),
                repository_root: repository.map(|r| r.text_of("root")).unwrap_or_default().to_owned(),
                repository_uuid: repository.map(|r| r.text_of("uuid")).unwrap_or_default().to_owned(),
                wc_root: wc.map(|w| w.text_of("wcroot-abspath").to_owned()).filter(|p| !p.is_empty()),
                schedule: wc.map(|w| w.text_of("schedule")).unwrap_or_default().to_owned(),
                checksum: wc.map(|w| w.text_of("checksum").to_owned()).filter(|c| !c.is_empty()),
                wc_format: wc.map(|w| w.text_of("wc-format").to_owned()).filter(|s| !s.is_empty()),
                last_changed_rev: commit.and_then(|c| c.attr("revision")?.parse().ok()),
                last_changed_author: commit.map(|c| c.text_of("author").to_owned()).unwrap_or_default(),
                last_changed_date_ms: commit.and_then(|c| time_ms(c.text_of("date"))).unwrap_or(0.0),
                conflict_files,
                conflicts,
                lock: entry.child("lock").map(lock),
                depth: wc.map(|w| w.text_of("depth")).unwrap_or_default().to_owned(),
                format: wc.map(|w| w.text_of("wc-compatible-version").to_owned()).filter(|v| !v.is_empty()),
                last_changed_ms: entry.child("commit").and_then(|c| time_ms(c.text_of("date"))).unwrap_or(0.0),
            }
        })
        .collect())
}

/// A path a revision changed (`svn log -v`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogPath {
    /// Repository path: `/trunk/a.txt`.
    pub path: String,
    /// `A`, `D`, `M` or `R`.
    pub action: String,
    /// `file`, `dir`, or empty from old servers.
    pub kind: String,
    pub copy_from: Option<(String, u64)>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LogEntry {
    pub revision: u64,
    pub author: String,
    pub time_ms: f64,
    pub message: String,
    pub paths: Vec<LogPath>,
}

pub(crate) fn log(xml: &[u8]) -> IdeResult<Vec<LogEntry>> {
    let root = parse(xml)?;
    Ok(root
        .all("logentry")
        .filter_map(|entry| {
            Some(LogEntry {
                revision: entry.attr("revision")?.parse().ok()?,
                author: entry.text_of("author").to_owned(),
                time_ms: time_ms(entry.text_of("date")).unwrap_or(0.0),
                message: entry.text_of("msg").to_owned(),
                paths: entry
                    .child("paths")
                    .map(|paths| {
                        paths
                            .all("path")
                            .map(|p| LogPath {
                                path: p.text.clone(),
                                action: p.attr("action").unwrap_or_default().to_owned(),
                                kind: p.attr("kind").unwrap_or_default().to_owned(),
                                copy_from: p
                                    .attr("copyfrom-path")
                                    .zip(p.attr("copyfrom-rev"))
                                    .and_then(|(path, rev)| Some((path.to_owned(), rev.parse().ok()?))),
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
            })
        })
        .collect())
}

/// Who last changed one line (`svn blame --xml`); no revision for a line not committed yet.
#[derive(Clone, Debug, PartialEq)]
pub struct BlameEntry {
    pub revision: Option<u64>,
    pub author: String,
    pub time_ms: f64,
}

pub(crate) fn blame(xml: &[u8]) -> IdeResult<Vec<BlameEntry>> {
    let root = parse(xml)?;
    let Some(target) = root.child("target") else { return Ok(Vec::new()) };
    Ok(target
        .all("entry")
        .map(|entry| match entry.child("commit") {
            Some(commit) => BlameEntry {
                revision: commit.attr("revision").and_then(|r| r.parse().ok()),
                author: commit.text_of("author").to_owned(),
                time_ms: time_ms(commit.text_of("date")).unwrap_or(0.0),
            },
            None => BlameEntry { revision: None, author: String::new(), time_ms: 0.0 },
        })
        .collect())
}

/// One path of `svn diff --summarize --xml`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Summary {
    /// As printed: relative to a working-copy target, a URL for a URL target.
    pub path: String,
    /// `added`, `deleted`, `modified` or `none` (only properties changed).
    pub item: String,
    pub props: String,
    pub kind: String,
}

pub(crate) fn summarize(xml: &[u8]) -> IdeResult<Vec<Summary>> {
    let root = parse(xml)?;
    let Some(paths) = root.child("paths") else { return Ok(Vec::new()) };
    Ok(paths
        .all("path")
        .map(|p| Summary {
            path: p.text.clone(),
            item: p.attr("item").unwrap_or_default().to_owned(),
            props: p.attr("props").unwrap_or("none").to_owned(),
            kind: p.attr("kind").unwrap_or_default().to_owned(),
        })
        .collect())
}

/// Property names of the first target of `svn proplist --xml`.
pub(crate) fn property_names(xml: &[u8]) -> IdeResult<Vec<String>> {
    let root = parse(xml)?;
    Ok(root
        .child("target")
        .map(|t| t.all("property").filter_map(|p| p.attr("name").map(str::to_owned)).collect())
        .unwrap_or_default())
}

/// Names and values of the first target of `svn proplist -v --xml`.
pub(crate) fn properties(xml: &[u8]) -> IdeResult<Vec<(String, String)>> {
    let root = parse(xml)?;
    Ok(root
        .child("target")
        .map(|t| t.all("property").filter_map(|p| Some((p.attr("name")?.to_owned(), p.text.clone()))).collect())
        .unwrap_or_default())
}

/// A folder entry of `svn list --xml`.
#[derive(Clone, Debug, PartialEq)]
pub struct ListEntry {
    pub name: String,
    pub kind: String,
    /// A file's size in bytes.
    pub size: Option<u64>,
    pub revision: Option<u64>,
    pub author: String,
    pub time_ms: f64,
}

/// Every `<list>` of `svn list --xml`, by its URL.
pub(crate) fn lists(xml: &[u8]) -> IdeResult<Vec<(String, Vec<ListEntry>)>> {
    let root = parse(xml)?;
    Ok(root
        .all("list")
        .map(|list| {
            let entries = list
                .all("entry")
                .map(|e| {
                    let commit = e.child("commit");
                    ListEntry {
                        name: e.text_of("name").to_owned(),
                        kind: e.attr("kind").unwrap_or_default().to_owned(),
                        size: e.text_of("size").trim().parse().ok(),
                        revision: commit.and_then(|c| c.attr("revision")?.parse().ok()),
                        author: commit.map(|c| c.text_of("author").to_owned()).unwrap_or_default(),
                        time_ms: commit.and_then(|c| time_ms(c.text_of("date"))).unwrap_or(0.0),
                    }
                })
                .collect();
            (list.attr("path").unwrap_or_default().to_owned(), entries)
        })
        .collect())
}

/// `2026-11-30T13:33:15.109852Z` as milliseconds since the epoch.
pub(crate) fn time_ms(text: &str) -> Option<f64> {
    let (date, time) = text.trim().strip_suffix('Z')?.split_once('T')?;
    let mut d = date.split('-').map(|p| p.parse::<i64>());
    let (y, m, day) = (d.next()?.ok()?, d.next()?.ok()?, d.next()?.ok()?);
    let mut t = time.split(':');
    let (h, min) = (t.next()?.parse::<i64>().ok()?, t.next()?.parse::<i64>().ok()?);
    let secs: f64 = t.next()?.parse().ok()?;
    // Days from the civil date (Howard Hinnant's algorithm).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 86_400 + h * 3600 + min * 60) as f64 + secs) * 1000.0)
}

/// Milliseconds since the epoch as a revision date for `-r`: `{2026-11-30T13:33:15.109Z}`.
pub(crate) fn date_revision(ms: f64) -> String {
    let ms = ms as i64;
    let (days, time) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // The civil date of a day (Howard Hinnant's algorithm, the inverse of the one above).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    let (h, min, sec, milli) = (time / 3_600_000, time / 60_000 % 60, time / 1000 % 60, time % 1000);
    format!("{{{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{sec:02}.{milli:03}Z}}")
}

#[cfg(test)]
mod tests {
    use super::*;

    // Output of svn 1.15.0, trimmed to the parts read.
    const STATUS: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<status>
<target
   path=".">
<entry
   path="a.txt">
<wc-status
   props="none"
   item="modified"
   revision="3">
<commit
   revision="3">
<author>aminoas</author>
<date>2026-11-30T13:33:15.109852Z</date>
</commit>
</wc-status>
<repos-status
   props="none"
   item="modified">
<commit
   revision="7">
<author>alice</author>
<date>2026-11-30T14:00:00.000000Z</date>
</commit>
<lock>
<owner>bob</owner>
<comment>locked</comment>
<created>2026-11-30T14:05:00.000000Z</created>
</lock>
</repos-status>
</entry>
<entry
   path="sub/c.txt">
<wc-status
   item="deleted"
   revision="3"
   props="none"
   moved-to="sub/d.txt">
</wc-status>
</entry>
<entry
   path="sub/d.txt">
<wc-status
   props="none"
   copied="true"
   moved-from="sub/c.txt"
   item="added">
</wc-status>
</entry>
<entry
   path="x &amp; y.txt">
<wc-status
   item="conflicted"
   props="none"
   tree-conflicted="true"
   revision="5">
<lock>
<token>opaquelocktoken:5830949e</token>
<owner>aminoas</owner>
<comment>mine</comment>
<created>2026-11-30T13:34:18.059706Z</created>
</lock>
</wc-status>
</entry>
</target>
<changelist
   name="ui">
<entry
   path="b.txt">
<wc-status
   props="modified"
   item="normal"
   revision="3">
</wc-status>
</entry>
</changelist>
</status>
"#;

    #[test]
    fn reads_status() {
        let entries = status(STATUS.as_bytes()).unwrap();
        assert_eq!(entries.len(), 5);
        assert_eq!(
            (entries[0].path.as_str(), entries[0].item.as_str(), entries[0].revision),
            ("a.txt", "modified", Some(3))
        );
        assert_eq!(
            (
                entries[0].repos_item.as_deref(),
                entries[0].repos_revision,
                entries[0].repos_author.as_str(),
                entries[0].repos_lock.as_ref().map(|l| l.owner.as_str())
            ),
            (Some("modified"), Some(7), "alice", Some("bob"))
        );
        assert_eq!(entries[1].moved_to.as_deref(), Some("./sub/d.txt"));
        assert!(
            entries[2].copied
                && entries[2].moved_from.as_deref() == Some("./sub/c.txt")
                && entries[2].revision.is_none()
        );
        assert_eq!(entries[3].path, "x & y.txt");
        assert!(entries[3].tree_conflicted);
        assert_eq!(entries[3].lock.as_ref().unwrap().comment, "mine");
        assert_eq!((entries[4].props.as_str(), entries[4].changelist.as_deref()), ("modified", Some("ui")));
    }

    #[test]
    fn reads_info_log_blame_and_summaries() {
        let info_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<info>
<entry
   revision="3"
   kind="file"
   path="a.txt">
<url>file:///r/trunk/a.txt</url>
<relative-url>^/trunk/a.txt</relative-url>
<repository>
<root>file:///r</root>
<uuid>5cb33d24</uuid>
</repository>
<wc-info>
<wcroot-abspath>/w</wcroot-abspath>
<schedule>normal</schedule>
</wc-info>
<conflict
   type="text"
   operation="update">
<prev-base-file>/w/a.txt.r3</prev-base-file>
<prev-wc-file>/w/a.txt.mine</prev-wc-file>
<cur-base-file>/w/a.txt.r5</cur-base-file>
</conflict>
</entry>
</info>"#;
        let info = &info(info_xml).unwrap()[0];
        assert_eq!((info.relative_url.as_str(), info.repository_root.as_str()), ("^/trunk/a.txt", "file:///r"));
        assert_eq!(info.wc_root.as_deref(), Some("/w"));
        assert_eq!(info.conflict_files, ["/w/a.txt.r3", "/w/a.txt.mine", "/w/a.txt.r5"]);
        assert_eq!(info.conflicts[0].theirs_file.as_deref(), Some("/w/a.txt.r5"));
        assert_eq!((info.conflicts[0].kind.as_str(), info.conflicts[0].operation.as_str()), ("text", "update"));

        // svn 1.15: a tree conflict (local edit, incoming delete) and a property conflict.
        let tree = br#"<?xml version="1.0" encoding="UTF-8"?>
<info>
<entry
   path="d.txt"
   revision="2"
   kind="file">
<tree-conflict
   operation="update"
   kind="file"
   reason="edit"
   victim="d.txt"
   action="delete">
<version
   revision="2"
   side="source-left"
   kind="file"
   path-in-repos="trunk/d.txt"
   repos-url="file:///r"/>
<version
   side="source-right"
   kind="none"
   path-in-repos="trunk/d.txt"
   repos-url="file:///r"
   revision="3"/>
</tree-conflict>
<conflict
   operation="update"
   type="property">
<prop-file>/w/p.txt.prej</prop-file>
</conflict>
</entry>
</info>"#;
        let info = &super::info(tree).unwrap()[0];
        let c = &info.conflicts[0];
        assert_eq!((c.kind.as_str(), c.reason.as_str(), c.action.as_str()), ("tree", "edit", "delete"));
        assert_eq!(c.right.as_ref().map(|v| (v.revision, v.kind.as_str())), Some((Some(3), "none")));
        assert_eq!(info.conflicts[1].kind, "property");
        assert_eq!(info.conflict_files, ["/w/p.txt.prej"]);

        let log_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<log>
<logentry
   revision="3">
<author>aminoas</author>
<date>2026-11-30T13:33:15.109852Z</date>
<paths>
<path
   action="M"
   prop-mods="false"
   text-mods="true"
   kind="file">/trunk/a.txt</path>
<path
   copyfrom-path="/trunk/sub/b.txt"
   copyfrom-rev="2"
   action="A"
   prop-mods="false"
   text-mods="false"
   kind="file">/trunk/sub/c.txt</path>
</paths>
<msg>first commit
with body</msg>
</logentry>
</log>"#;
        let entry = &log(log_xml).unwrap()[0];
        assert_eq!((entry.revision, entry.message.as_str()), (3, "first commit\nwith body"));
        assert_eq!(entry.paths[1].copy_from, Some(("/trunk/sub/b.txt".to_owned(), 2)));
        assert_eq!(entry.time_ms, 1_796_045_595_109.852);

        let blame_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<blame>
<target
   path="a.txt">
<entry
   line-number="1">
<commit
   revision="2">
<author>aminoas</author>
<date>2026-11-30T13:33:13.125900Z</date>
</commit>
</entry>
<entry
   line-number="2">
</entry>
</target>
</blame>"#;
        let lines = blame(blame_xml).unwrap();
        assert_eq!(lines[0].revision, Some(2));
        assert_eq!(lines[1].revision, None);

        let summary_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<diff>
<paths>
<path
   item="none"
   props="modified"
   kind="dir">sub</path>
<path
   kind="file"
   item="deleted"
   props="none">sub/b.txt</path>
</paths>
</diff>"#;
        let summary = summarize(summary_xml).unwrap();
        assert_eq!((summary[1].path.as_str(), summary[1].item.as_str()), ("sub/b.txt", "deleted"));

        let props = br#"<?xml version="1.0" encoding="UTF-8"?>
<properties>
<target
   path="run.sh">
<property
   name="svn:executable"/>
</target>
</properties>"#;
        assert_eq!(property_names(props).unwrap(), ["svn:executable"]);
        let values = b"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<properties>\n<target\n   path=\"wc4\">\n<property\n   name=\"svn:ignore\">*.o\n*.tmp\n</property>\n</target>\n</properties>\n";
        assert_eq!(properties(values).unwrap(), [("svn:ignore".to_owned(), "*.o\n*.tmp\n".to_owned())]);
        let list = br#"<?xml version="1.0" encoding="UTF-8"?>
<lists>
<list
   path="file:///r/branches">
<entry
   kind="dir">
<name>feat</name>
<commit
   revision="13">
<author>aminoas</author>
<date>2026-11-30T15:14:38.746942Z</date>
</commit>
</entry>
<entry
   kind="file">
<name>notes.txt</name>
<size>42</size>
<commit
   revision="14">
<author>bob</author>
<date>2026-11-30T15:15:38.000000Z</date>
</commit>
</entry>
</list>
</lists>"#;
        let lists = lists(list).unwrap();
        assert_eq!(lists[0].0, "file:///r/branches");
        assert_eq!(
            (lists[0].1[0].name.as_str(), lists[0].1[0].revision, lists[0].1[0].author.as_str(), lists[0].1[0].size),
            ("feat", Some(13), "aminoas", None)
        );
        assert_eq!(
            (lists[0].1[1].name.as_str(), lists[0].1[1].revision, lists[0].1[1].author.as_str(), lists[0].1[1].size),
            ("notes.txt", Some(14), "bob", Some(42))
        );
    }

    #[test]
    fn reads_times() {
        assert_eq!(time_ms("1970-01-01T00:00:00.000000Z"), Some(0.0));
        assert_eq!(time_ms("2000-03-01T00:00:01.5Z"), Some(951_868_801_500.0));
        assert_eq!(time_ms("garbage"), None);
    }

    #[test]
    fn dates_a_revision_as_svn_reads_it() {
        for date in ["1970-01-01T00:00:00.000Z", "2024-02-29T23:59:59.999Z", "2026-03-01T00:00:00.000Z"] {
            assert_eq!(date_revision(time_ms(date).unwrap()), format!("{{{date}}}"));
        }
        assert_eq!(date_revision(-1.0), "{1969-12-31T23:59:59.999Z}");
    }
}
