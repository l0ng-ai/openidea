//! Completion of Maven coordinates in a POM: inside a `<dependency>`, the
//! `<groupId>`, `<artifactId>` and `<version>` values are completed from the
//! local repository layout (`<repo>/<group path>/<artifactId>/<version>/…`).
//! The Maven Central search endpoint tops the lists up remotely; the host op
//! fetches those (cached) and merges them behind the local ones, so this side
//! stays pure text and directory logic and tests build their own repositories.

use super::xml::{self, Element};
use super::{ManagedCompletionDep, element_path, interpolate, read_properties};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::cmp::Ordering;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};

/// The coordinate element a POM completion fills.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PomCompletionKind {
    /// The dependency's `<groupId>`.
    GroupId,
    /// The dependency's `<artifactId>`.
    ArtifactId,
    /// The dependency's `<version>`.
    Version,
}

/// One suggestion: the coordinate as inserted, and an optional note shown in
/// the lookup (the owning group of an artifactId, its newest installed version).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PomCompletionOption {
    /// The text the completion inserts (`org.example.lib`, `example-lib`, `1.2.0`).
    pub label: String,
    pub detail: Option<String>,
    /// Owning `<groupId>` when completing `<artifactId>`, for backfilling a missing or empty sibling.
    #[serde(default)]
    #[specta(optional)]
    pub group_id: Option<String>,
    /// Suggested `<version>` when completing `<artifactId>`, for backfilling a missing or empty sibling.
    #[serde(default)]
    #[specta(optional)]
    pub version: Option<String>,
    /// Whether `<dependencyManagement>` already manages this coordinate's version.
    #[serde(default)]
    #[specta(optional)]
    pub managed: bool,
}

impl PomCompletionOption {
    pub fn simple(label: String, detail: Option<String>) -> Self {
        Self { label, detail, group_id: None, version: None, managed: false }
    }
}

/// The completion offered at a caret of a POM: the replaced value span (UTF-16
/// offsets) and the suggestions, local ones first.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PomCompletion {
    /// UTF-16 offset where the completed text starts: the value's first character.
    pub from: u32,
    /// UTF-16 offset where the replaced value ends: past the caret when the caret
    /// sits inside an existing value, which is then replaced whole.
    pub to: u32,
    /// Which coordinate element the caret is in.
    pub kind: PomCompletionKind,
    /// The suggestions, local repository first.
    pub options: Vec<PomCompletionOption>,
}

/// Where the caret sits in a `<dependency>` coordinate element: what is being
/// completed, the typed prefix, and the sibling coordinates the rest need.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PomCompletionTarget {
    /// UTF-16 offset of the value's first character (the caret in an empty value).
    pub from: u32,
    /// UTF-16 offset past the value's last character (the caret in an empty value).
    pub to: u32,
    /// The value typed so far: the text between `from` and the caret, trimmed.
    pub typed: String,
    pub kind: PomCompletionKind,
    /// The interpolated `<groupId>` sibling, when completing the artifactId or
    /// version and the group is resolved (no unresolved `${property}`).
    pub group: Option<String>,
    /// Whether `<groupId>` has non-empty text that could not be interpolated
    /// (unresolved `${property}`), so cross-group artifact suggestions would be wrong.
    pub group_unresolved: bool,
    /// The interpolated `<artifactId>` sibling, when completing the version.
    pub artifact: Option<String>,
    /// Sibling `<type>` (defaults to `"jar"`), for matching `<dependencyManagement>`.
    pub dep_type: String,
    /// Sibling `<classifier>`, if any, for matching `<dependencyManagement>`.
    pub classifier: Option<String>,
    /// Whether `<type>` or `<classifier>` has non-empty text that could not be interpolated
    /// (unresolved `${property}`), so `<dependencyManagement>` matching must be skipped.
    pub qualifier_unresolved: bool,
    /// Whether `<dependencyManagement>` applies to this `<dependency>` (true only for project
    /// `<dependencies>` and `<profile><dependencies>`, never inside `<dependencyManagement>` or
    /// `<plugin><dependencies>`).
    pub management_applies: bool,
}

/// A coordinate element's text, with the POM's own `${properties}` replaced;
/// `None` when the element is missing or a property stays unresolved (the
/// coordinates behind it are not known without the parent chain, which the
/// completion does not follow).
fn coordinate(e: Option<&Element>, props: &HashMap<String, String>) -> Option<String> {
    let text = interpolate(e?.text.trim(), props);
    (!text.is_empty() && !text.contains("${")).then_some(text)
}

fn own_properties(root: &Element) -> HashMap<String, String> {
    read_properties(root.child("properties")).into_iter().collect()
}

/// UTF-16 offset -> byte offset, clamped to `text`.
fn utf16_to_byte(text: &str, offset: u32) -> usize {
    let mut seen = 0u32;
    for (byte, c) in text.char_indices() {
        if seen >= offset {
            return byte;
        }
        seen += c.len_utf16() as u32;
    }
    text.len()
}

/// Byte offset -> UTF-16 offset.
fn utf16_at(text: &str, byte: usize) -> u32 {
    text[..byte].encode_utf16().count() as u32
}

/// Byte offset just past the start tag's `>` of the element at `start`.
fn start_tag_end(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut i = start.checked_add(1)?;
    let mut quote = None;
    while i < bytes.len() {
        match (quote, bytes[i]) {
            (Some(q), b) if b == q => quote = None,
            (Some(_), _) => {}
            (None, b'"' | b'\'') => quote = Some(bytes[i]),
            (None, b'>') => return Some(i + 1),
            _ => {}
        }
        i += 1;
    }
    None
}

/// What to complete at the caret (`offset`, UTF-16) of the POM `text`: the
/// `<groupId>` / `<artifactId>` / `<version>` element of a `<dependency>` the
/// caret sits in the value of. `None` everywhere else — other elements, carets
/// in an end tag or a `${property}` reference.
pub fn completion_target(text: &str, offset: u32) -> Option<PomCompletionTarget> {
    completion_target_with_properties(text, offset, None)
}

/// [`completion_target`] using pre-resolved inherited + own POM properties when available.
pub fn completion_target_with_properties(
    text: &str,
    offset: u32,
    resolved_props: Option<&HashMap<String, String>>,
) -> Option<PomCompletionTarget> {
    let root = xml::parse(text).filter(|e| e.name == "project")?;
    let at = utf16_to_byte(text, offset);
    // A caret at the very end of the input sits in the element still being
    // typed, whose range reaches to the input's end; step back one character
    // so `element_path` sees it (the caret's own offset stays `at`).
    let probe = if at == text.len() && at > 0 {
        let mut p = at - 1;
        while p > 0 && !text.is_char_boundary(p) {
            p -= 1;
        }
        p
    } else {
        at
    };
    let elements = element_path(&root, probe);
    let e = *elements.last()?;
    let parent = elements.get(elements.len().checked_sub(2)?)?;
    let kind = match e.name.as_str() {
        "groupId" => PomCompletionKind::GroupId,
        "artifactId" => PomCompletionKind::ArtifactId,
        "version" => PomCompletionKind::Version,
        _ => return None,
    };
    if parent.name != "dependency" || at > e.inner_end {
        return None;
    }
    let inner_start = start_tag_end(text, e.start)?;
    let value = &text[inner_start..e.inner_end.max(inner_start)];
    if value.contains("${") {
        return None; // Property references are goto-declaration territory, not completion.
    }
    let lead = value.len() - value.trim_start().len();
    let trail = value.len() - value.trim_end().len();
    let (mut from, mut to) = (inner_start + lead, e.inner_end.max(inner_start) - trail);
    if from > to {
        // A value of whitespace only: complete at the caret.
        from = at.min(to);
        to = to.max(from);
    }
    from = from.min(at);
    to = to.max(from);
    let owned_props;
    let props = match resolved_props {
        Some(p) => p,
        None => {
            owned_props = own_properties(&root);
            &owned_props
        }
    };
    let group_el = parent.child("groupId");
    let group = (kind != PomCompletionKind::GroupId).then(|| coordinate(group_el, props)).flatten();
    let group_unresolved =
        kind != PomCompletionKind::GroupId && group.is_none() && group_el.is_some_and(|el| !el.text.trim().is_empty());
    let artifact =
        (kind == PomCompletionKind::Version).then(|| coordinate(parent.child("artifactId"), props)).flatten();
    let type_el = parent.child("type");
    let resolved_type = coordinate(type_el, props);
    let classifier_el = parent.child("classifier");
    let classifier = coordinate(classifier_el, props);
    let qualifier_unresolved = (resolved_type.is_none() && type_el.is_some_and(|el| !el.text.trim().is_empty()))
        || (classifier.is_none() && classifier_el.is_some_and(|el| !el.text.trim().is_empty()));
    let dep_type = resolved_type.unwrap_or_else(|| "jar".to_owned());
    let path_names: Vec<&str> = elements.iter().map(|el| el.name.as_str()).collect();
    let management_applies = matches!(
        path_names.as_slice(),
        ["project", "dependencies", "dependency", _]
            | ["project", "profiles", "profile", "dependencies", "dependency", _]
    );
    let typed = text[from..at].trim().to_owned();
    Some(PomCompletionTarget {
        from: utf16_at(text, from),
        to: utf16_at(text, to),
        typed,
        kind,
        group,
        group_unresolved,
        artifact,
        dep_type,
        classifier,
        qualifier_unresolved,
        management_applies,
    })
}

/// Suggestions from the POM's effective `<dependencyManagement>` (own, parent chain, and imported
/// BOMs) when completing `<artifactId>` in a `<dependencies>` block where management applies.
pub fn managed_options(managed: &[ManagedCompletionDep], target: &PomCompletionTarget) -> Vec<PomCompletionOption> {
    if target.kind != PomCompletionKind::ArtifactId
        || !target.management_applies
        || target.group_unresolved
        || target.qualifier_unresolved
    {
        return Vec::new();
    }
    let mut out: Vec<PomCompletionOption> = managed
        .iter()
        .filter(|dep| {
            dep.dep_type == target.dep_type
                && dep.classifier == target.classifier
                && dep.artifact_id.starts_with(&target.typed)
                && target.group.as_deref().is_none_or(|g| g == dep.group_id)
        })
        .map(|dep| PomCompletionOption {
            label: dep.artifact_id.clone(),
            detail: if target.group.is_some() { dep.version.clone() } else { Some(dep.group_id.clone()) },
            group_id: Some(dep.group_id.clone()),
            version: dep.version.clone(),
            managed: dep.has_version,
        })
        .collect();
    out.sort_by(|a, b| {
        (a.label != target.typed)
            .cmp(&(b.label != target.typed))
            .then_with(|| a.label.cmp(&b.label))
            .then_with(|| a.group_id.cmp(&b.group_id))
    });
    out.truncate(MAX_ARTIFACT_OPTIONS);
    out
}

/// The suggestions the local repository at `repo` offers for `target`: group
/// ids installed under it, the artifacts of the target's group (or across all
/// groups when `<groupId>` is missing/empty), or the versions of the target's
/// artifact. Every scan is bounded (see `SCAN_BUDGET`) and reads only directory
/// listings of `repo` — nothing outside it, no jar contents.
pub fn local_options(repo: &Path, target: &PomCompletionTarget) -> Vec<PomCompletionOption> {
    let mut budget = SCAN_BUDGET;
    match target.kind {
        // `org.spr` completes the `spr` part under `org/`, `org.` the next
        // segment under `org/`; every typed segment is validated so POM text
        // cannot walk out of the repository.
        PomCompletionKind::GroupId => {
            let segments: Vec<&str> = target.typed.split('.').collect();
            let (partial, base) = segments.split_last().unwrap_or((&"", &[]));
            if base.iter().all(|s| segment(s)) {
                let dir = base.iter().fold(repo.to_path_buf(), |p, s| p.join(s));
                scan_groups(&dir, &base.join("."), partial, &mut budget)
            } else {
                Vec::new()
            }
        }
        PomCompletionKind::ArtifactId => match target.group.as_deref() {
            Some(g) => {
                repo_dir(repo, &[g]).map_or_else(Vec::new, |dir| scan_artifacts(&dir, g, &target.typed, &mut budget))
            }
            None if !target.group_unresolved => scan_artifacts_any_group(repo, &target.typed, &mut budget),
            None => Vec::new(),
        },
        PomCompletionKind::Version => target
            .group
            .as_deref()
            .zip(target.artifact.as_deref())
            .and_then(|(g, a)| repo_dir(repo, &[g, a]))
            .map_or_else(Vec::new, |dir| scan_versions(&dir, &target.typed, &mut budget)),
    }
}

/// Directory listings one completion may read: the scans are interactive, so
/// they stop before they could be felt, and a huge repository simply yields
/// fewer suggestions (its shallowest first — the walk is breadth-preferring).
const SCAN_BUDGET: u32 = 2048;
/// Suggestion caps per kind: group ids and artifact ids fill a lookup page,
/// versions list an artifact's releases.
const MAX_GROUP_OPTIONS: usize = 60;
const MAX_ARTIFACT_OPTIONS: usize = 60;
const MAX_VERSION_OPTIONS: usize = 100;
/// The cap the merged list (local plus Maven Central's) is truncated to.
pub const MAX_OPTIONS: usize = 100;

/// A directory entry whose name passes the repository layout's alphabet
/// (mirrors `sources::artifact`'s): letters, digits, `._-`. Path separators
/// and `..` never pass, so a POM's `${…}`-free text cannot traverse out of
/// the repository.
fn segment(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

/// The subdirectories of `dir` with repository-layout names, spending `budget`
/// on the listing; `None` when the budget ran out before `dir` was listed.
fn subdirs(dir: &Path, budget: &mut u32) -> Option<Vec<String>> {
    if *budget == 0 {
        return None;
    }
    *budget -= 1;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Some(Vec::new());
    };
    let mut names = Vec::new();
    for entry in entries.flatten() {
        // The budget bounds file-type checks too: a plain listing answers.
        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false)
            && let Ok(name) = entry.file_name().into_string()
            && segment(&name)
        {
            names.push(name);
        }
    }
    Some(names)
}

/// Whether `dir` holds files — a version directory does (jar, pom, the
/// tracking files), a group path segment never does.
fn holds_files(dir: &Path, budget: &mut u32) -> bool {
    if *budget == 0 {
        return false;
    }
    *budget -= 1;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
}

/// Whether the version directory `dir` holds the version: its `.pom` or a `.jar`. A failed
/// download leaves only `*.lastUpdated` tracking files behind, for a version that may not
/// even exist (one typed while the POM was being edited).
fn installed(dir: &Path, budget: &mut u32) -> bool {
    if *budget == 0 {
        return false;
    }
    *budget -= 1;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|e| {
        e.file_type().map(|t| t.is_file()).unwrap_or(false)
            && e.file_name().to_str().is_some_and(|n| n.ends_with(".pom") || n.ends_with(".jar"))
    })
}

/// Whether `dir` is an artifact directory: it holds versions of one artifact,
/// recognizable by a `maven-metadata*.xml` beside them or a child directory
/// holding files. A group segment's children are directories without files.
fn artifact_dir(dir: &Path, budget: &mut u32) -> bool {
    if *budget == 0 {
        return false;
    }
    *budget -= 1;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else { continue };
        if name.starts_with("maven-metadata") {
            return true;
        }
    }
    let Some(children) = subdirs(dir, budget) else { return false };
    children.iter().any(|c| holds_files(&dir.join(c), budget))
}

/// Whether `dir` is a group directory (holds artifact directories) and whether
/// it also holds deeper group segments worth descending into.
fn group_dir(dir: &Path, budget: &mut u32) -> Option<(bool, bool)> {
    let children = subdirs(dir, budget)?;
    let (mut group, mut descend) = (false, false);
    for child in &children {
        if artifact_dir(&dir.join(child), budget) {
            group = true;
        } else {
            descend = true;
        }
    }
    Some((group, descend))
}

/// The group ids installed under `dir` (which the typed prefix `prefix` —
/// "" for the repository root — already names), completing the partial last
/// segment `partial`, shallower groups first.
fn scan_groups(dir: &Path, prefix: &str, partial: &str, budget: &mut u32) -> Vec<PomCompletionOption> {
    let mut out = Vec::new();
    scan_groups_into(dir, prefix, partial, &mut out, budget);
    out.sort_by(|a, b| a.label.cmp(&b.label));
    out
}

fn scan_groups_into(dir: &Path, prefix: &str, partial: &str, out: &mut Vec<PomCompletionOption>, budget: &mut u32) {
    if out.len() >= MAX_GROUP_OPTIONS {
        return;
    }
    let Some(children) = subdirs(dir, budget) else { return };
    for name in children {
        if !name.starts_with(partial) {
            continue;
        }
        let path = dir.join(&name);
        let label = if prefix.is_empty() { name.clone() } else { format!("{prefix}.{name}") };
        let Some((group, descend)) = group_dir(&path, budget) else { return };
        if group {
            out.push(PomCompletionOption::simple(label.clone(), None));
            if out.len() >= MAX_GROUP_OPTIONS {
                return;
            }
        }
        // Deeper groups (org.example under org.example's own parent) follow the
        // shallower ones, so a truncated scan of a huge repository still offers
        // every first-level segment.
        if descend {
            scan_groups_into(&path, &label, "", out, budget);
        }
    }
}

/// The artifact ids installed under the group directory `dir`, completing the
/// typed prefix, each with its newest installed version as the detail.
fn scan_artifacts(dir: &Path, group: &str, typed: &str, budget: &mut u32) -> Vec<PomCompletionOption> {
    let Some(children) = subdirs(dir, budget) else { return Vec::new() };
    let mut out = Vec::new();
    for name in children {
        if !name.starts_with(typed) || !artifact_dir(&dir.join(&name), budget) {
            continue;
        }
        let version = newest_version(&dir.join(&name), budget);
        out.push(PomCompletionOption {
            label: name,
            detail: version.clone(),
            group_id: Some(group.to_owned()),
            version,
            managed: false,
        });
    }
    out.sort_by(|a, b| a.label.cmp(&b.label));
    out.truncate(MAX_ARTIFACT_OPTIONS);
    out
}

struct DirInfo {
    has_artifact_file: bool,
    subdirs: Vec<String>,
}

fn read_dir_info(dir: &Path, budget: &mut u32) -> Option<DirInfo> {
    if *budget == 0 {
        return None;
    }
    *budget -= 1;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Some(DirInfo { has_artifact_file: false, subdirs: Vec::new() });
    };
    let mut info = DirInfo { has_artifact_file: false, subdirs: Vec::new() };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        let Ok(name) = entry.file_name().into_string() else { continue };
        if ft.is_dir() {
            if segment(&name) {
                info.subdirs.push(name);
            }
        } else if ft.is_file() && (name.ends_with(".pom") || name.ends_with(".jar")) {
            info.has_artifact_file = true;
        }
    }
    info.subdirs.sort();
    Some(info)
}

/// Scans `repo` breadth-first (iterative queue, bounded by `SCAN_BUDGET` and depth 10) for
/// installed artifacts whose `artifactId` starts with `typed`, regardless of `<groupId>`.
///
/// Every popped directory is inspected uniformly: a directory is an installed artifact iff at
/// least one child directory holds `.pom`/`.jar` files (group-level `maven-metadata-*.xml`
/// plugin registries never prune subtrees or produce phantom artifacts), and non-version
/// subdirectories are always enqueued so artifacts under a group sharing `typed` (such as
/// `com.google.guava:guava` or `org.apache.maven:maven-core`) are never skipped.
fn scan_artifacts_any_group(repo: &Path, typed: &str, budget: &mut u32) -> Vec<PomCompletionOption> {
    const MAX_DEPTH: usize = 10;
    let mut out: Vec<PomCompletionOption> = Vec::new();
    let mut queue: VecDeque<(PathBuf, Vec<String>)> = VecDeque::new();
    let Some(root_info) = read_dir_info(repo, budget) else { return out };
    for top in root_info.subdirs {
        queue.push_back((repo.join(&top), vec![top]));
    }
    while let Some((dir, parts)) = queue.pop_front() {
        if out.len() >= MAX_ARTIFACT_OPTIONS {
            break;
        }
        let Some(info) = read_dir_info(&dir, budget) else { break };
        if info.has_artifact_file {
            continue;
        }
        let matching_artifact = parts.len() >= 2 && parts.last().is_some_and(|a| a.starts_with(typed));
        if matching_artifact {
            let mut versions = Vec::new();
            let mut non_version_subdirs = Vec::new();
            let mut exhausted = false;
            for sub in info.subdirs {
                if *budget == 0 {
                    exhausted = true;
                    break;
                }
                if installed(&dir.join(&sub), budget) {
                    versions.push(sub);
                } else {
                    non_version_subdirs.push(sub);
                }
            }
            if exhausted {
                // Budget ran out mid-artifact: discard partial version scan so we never backfill a stale version.
                break;
            }
            if !versions.is_empty() {
                let artifact = parts.last().unwrap().clone();
                let group = parts[..parts.len() - 1].join(".");
                let version = versions.into_iter().max_by(|a, b| compare_versions(a, b));
                out.push(PomCompletionOption {
                    label: artifact,
                    detail: Some(group.clone()),
                    group_id: Some(group),
                    version,
                    managed: false,
                });
            }
            if parts.len() < MAX_DEPTH {
                for sub in non_version_subdirs {
                    let mut next = parts.clone();
                    next.push(sub.clone());
                    queue.push_back((dir.join(&sub), next));
                }
            }
        } else if parts.len() < MAX_DEPTH {
            for sub in info.subdirs {
                // Maven splits `groupId` on `.`, so a directory name containing `.` is either a
                // version directory (`4.1.100.Final`) or a dotted `artifactId` — never a group
                // segment. Skipping non-matching dotted directories avoids spending `SCAN_BUDGET`
                // on version directories of unrelated artifacts.
                if sub.contains('.') && !sub.starts_with(typed) {
                    continue;
                }
                let mut next = parts.clone();
                next.push(sub.clone());
                queue.push_back((dir.join(&sub), next));
            }
        }
    }
    out.sort_by(|a, b| {
        (a.label != typed)
            .cmp(&(b.label != typed))
            .then_with(|| a.label.cmp(&b.label))
            .then_with(|| a.group_id.cmp(&b.group_id))
    });
    out.truncate(MAX_ARTIFACT_OPTIONS);
    out
}

/// The newest version directory of the artifact at `dir`, by Maven's ordering.
fn newest_version(dir: &Path, budget: &mut u32) -> Option<String> {
    let children = subdirs(dir, budget)?;
    children.into_iter().filter(|name| installed(&dir.join(name), budget)).max_by(|a, b| compare_versions(a, b))
}

/// The versions installed of the artifact at `dir`, completing the typed
/// prefix, newest first.
fn scan_versions(dir: &Path, typed: &str, budget: &mut u32) -> Vec<PomCompletionOption> {
    let Some(children) = subdirs(dir, budget) else { return Vec::new() };
    let mut out: Vec<_> = children
        .into_iter()
        .filter(|name| name.starts_with(typed) && installed(&dir.join(name), budget))
        .map(|name| PomCompletionOption::simple(name, None))
        .collect();
    out.sort_by(|a, b| compare_versions(&b.label, &a.label));
    out.truncate(MAX_VERSION_OPTIONS);
    out
}

/// The repository directory of `coordinates` (a group id, or a group and an artifact
/// id): the group's dots are directories, an artifact id is one directory whatever dots
/// it has (`org/eclipse/platform/org.eclipse.core.runtime`). Each segment is validated
/// against the layout's alphabet so POM text cannot walk outside `repo`.
fn repo_dir(repo: &Path, coordinates: &[&str]) -> Option<PathBuf> {
    let (group, artifact) = coordinates.split_first()?;
    let segments: Vec<&str> = group.split('.').chain(artifact.iter().copied()).collect();
    segments.iter().all(|s| segment(s)).then(|| segments.iter().fold(repo.to_path_buf(), |p, s| p.join(s)))
}

/// Maven-ish version order, best-effort (a full `ComparableVersion` is out of
/// proportion for ordering a lookup): numeric runs compare numerically, letter
/// runs by their qualifier rank (`alpha < beta < m < rc < snapshot < release <
/// sp`, unknown ones with releases lexically); missing parts rank as zero.
fn compare_versions(a: &str, b: &str) -> Ordering {
    fn tokens(v: &str) -> Vec<String> {
        v.split(|c: char| !c.is_ascii_alphanumeric()).filter(|t| !t.is_empty()).map(str::to_ascii_lowercase).collect()
    }
    fn rank(t: &str) -> Option<u8> {
        match t {
            "a" | "alpha" => Some(0),
            "b" | "beta" => Some(1),
            "m" | "milestone" => Some(2),
            "rc" | "cr" => Some(3),
            "snapshot" => Some(4),
            "" | "ga" | "final" => Some(5),
            "sp" => Some(6),
            _ => None,
        }
    }
    let (a, b) = (tokens(a), tokens(b));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).map(String::as_str), b.get(i).map(String::as_str));
        let (xn, yn) = (x.and_then(|s| s.parse::<u64>().ok()), y.and_then(|s| s.parse::<u64>().ok()));
        let order = match (xn, yn) {
            // Numbers compare numerically; a number outranks a qualifier.
            (Some(xn), Some(yn)) => xn.cmp(&yn),
            (Some(_), None) if y.is_some() => return Ordering::Greater,
            (None, Some(_)) if x.is_some() => return Ordering::Less,
            _ => {
                let xr = x.and_then(rank).unwrap_or(5);
                let yr = y.and_then(rank).unwrap_or(5);
                if xr != yr { xr.cmp(&yr) } else { x.unwrap_or("").cmp(y.unwrap_or("")) }
            }
        };
        if order != Ordering::Equal {
            return order;
        }
    }
    Ordering::Equal
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A small local repository: every file is laid out as Maven installs it,
    /// so the scans recognize group, artifact and version directories.
    fn repo(dir: &Path) -> PathBuf {
        let repo = dir.join("repository");
        for file in [
            "org/apache/maven/maven-core/4.0.0-rc-5/maven-core-4.0.0-rc-5.jar",
            "org/apache/maven/plugins/maven-compiler-plugin/3.8.1/maven-compiler-plugin-3.8.1.jar",
            "org/example/lib/1.0/lib-1.0.jar",
            "org/example/lib/1.9.1/lib-1.9.1.jar",
            "org/example/lib/1.10/lib-1.10.jar",
            "org/example/lib/2.0-beta-1/lib-2.0-beta-1.jar",
            "org/example/lib/2.0/lib-2.0.pom",
            "net/nu/netty/4.1.100/netty-4.1.100.jar",
            "org/eclipse/platform/org.eclipse.core.runtime/3.31.0/org.eclipse.core.runtime-3.31.0.jar",
            // Failed downloads (a version typed while editing): tracking files only, not installed.
            "org/example/lib/2/lib-2.jar.lastUpdated",
            "org/example/lib/3.0/lib-3.0.pom.lastUpdated",
        ] {
            let path = repo.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, b"").unwrap();
        }
        repo
    }

    fn target(text: &str, needle: &str) -> Option<PomCompletionTarget> {
        completion_target(text, (text.find(needle).unwrap() + needle.len()) as u32)
    }

    fn make_target(
        kind: PomCompletionKind,
        typed: &str,
        group: Option<&str>,
        artifact: Option<&str>,
    ) -> PomCompletionTarget {
        PomCompletionTarget {
            from: 0,
            to: 0,
            typed: typed.into(),
            kind,
            group: group.map(str::to_owned),
            group_unresolved: false,
            artifact: artifact.map(str::to_owned),
            dep_type: "jar".into(),
            classifier: None,
            qualifier_unresolved: false,
            management_applies: true,
        }
    }

    #[test]
    fn completes_each_coordinate_element_of_a_dependency() {
        let text = "<project><dependencies><dependency>\
<groupId>org.example</groupId><artifactId>lib</artifactId><version>1.0</version>\
</dependency></dependencies></project>";
        let t = target(text, "<groupId>org.example").unwrap();
        assert_eq!(t.kind, PomCompletionKind::GroupId);
        assert_eq!(t.typed, "org.example");
        assert_eq!((t.from, t.to), (44, 55));
        assert!(t.group.is_none() && t.artifact.is_none());

        let t = target(text, "<artifactId>lib").unwrap();
        assert_eq!(t.kind, PomCompletionKind::ArtifactId);
        assert_eq!(t.typed, "lib");
        assert_eq!(t.group.as_deref(), Some("org.example"));
        assert!(t.artifact.is_none());

        let t = target(text, "<version>1.0").unwrap();
        assert_eq!(t.kind, PomCompletionKind::Version);
        assert_eq!(t.typed, "1.0");
        assert_eq!(t.group.as_deref(), Some("org.example"));
        assert_eq!(t.artifact.as_deref(), Some("lib"));
    }

    #[test]
    fn completes_while_the_element_is_being_typed_and_the_value_is_empty() {
        let empty = "<project><dependencies><dependency><groupId></groupId></dependency></dependencies></project>";
        let t = target(empty, "<groupId>").unwrap();
        assert_eq!(t.kind, PomCompletionKind::GroupId);
        assert_eq!(t.typed, "");
        assert_eq!(t.from, t.to);

        let open = "<project><dependencies><dependency><artifactId>li";
        let t = target(open, "li").unwrap();
        assert_eq!(t.kind, PomCompletionKind::ArtifactId);
        assert_eq!(t.typed, "li");
        // The value under construction ends with the input and is replaced whole.
        assert_eq!(t.to, open.len() as u32);
    }

    #[test]
    fn completes_only_dependency_coordinates() {
        // The same elements outside a <dependency> get nothing: a <plugin> is
        // completed by the repository, not coordinates.
        let plugin =
            "<project><build><plugins><plugin><groupId>org.apache.maven</groupId></plugin></plugins></build></project>";
        assert_eq!(target(plugin, "<groupId>org.apache.maven"), None);
        // A caret in the end tag, or on a `${property}` value, is not a completion.
        let text =
            "<project><dependencies><dependency><groupId>org.example</groupId></dependency></dependencies></project>";
        assert_eq!(target(text, "</groupId>"), None);
        let property = "<project><dependencies><dependency><groupId>${example.group}</groupId></dependency></dependencies></project>";
        assert_eq!(target(property, "${example.group}"), None);
        // A dependency's groupId is required before its artifacts can be listed.
        let no_group =
            "<project><dependencies><dependency><artifactId>lib</artifactId></dependency></dependencies></project>";
        let t = target(no_group, "<artifactId>lib").unwrap();
        assert!(t.group.is_none());
    }

    #[test]
    fn interpolates_the_poms_own_properties_for_siblings() {
        let text = "<project>\
<properties><example.group>org.example</example.group><example.version>2.0</example.version></properties>\
<dependencies><dependency><groupId>${example.group}</groupId><artifactId>lib</artifactId><version>${example.version}</version></dependency></dependencies>\
</project>";
        // The groupId the caret is typing stays a completion; the siblings resolve.
        let t = target(text, "<artifactId>lib").unwrap();
        assert_eq!(t.group.as_deref(), Some("org.example"));
        // A `${property}` under the caret itself gets nothing to complete.
        assert_eq!(target(text, "<version>${example.version}"), None);
    }

    #[test]
    fn local_scan_lists_installed_groups_shallowest_first() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo(tmp.path());
        let options = |typed: &str| {
            local_options(&repo, &make_target(PomCompletionKind::GroupId, typed, None, None))
                .into_iter()
                .map(|o| o.label)
                .collect::<Vec<_>>()
        };
        // Only directories holding artifacts are group ids: `net` and `org`
        // alone never receive an install, their deeper levels do.
        let org = ["org.apache.maven", "org.apache.maven.plugins", "org.eclipse.platform", "org.example"];
        assert_eq!(options(""), [&["net.nu"][..], &org].concat());
        assert_eq!(options("org"), org);
        assert_eq!(options("org."), org);
        assert_eq!(options("org.spr"), Vec::<String>::new());
        assert_eq!(options("net."), ["net.nu"]);
    }

    #[test]
    fn local_scan_lists_artifacts_of_the_group_with_their_newest_version() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo(tmp.path());
        let options = |typed: &str| {
            local_options(&repo, &make_target(PomCompletionKind::ArtifactId, typed, Some("org.example"), None))
                .into_iter()
                .map(|o| (o.label, o.detail, o.group_id, o.version))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            options(""),
            [("lib".to_owned(), Some("2.0".to_owned()), Some("org.example".to_owned()), Some("2.0".to_owned()))]
        );
        assert_eq!(options("net"), Vec::new());
    }

    #[test]
    fn local_scan_lists_artifacts_by_prefix_without_group_id() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo(tmp.path());
        // Add group-level plugin metadata, a group sharing the artifact name (`com.google.guava:guava`),
        // and a failed `.lastUpdated`-only artifact with `maven-metadata.xml` (no installed versions).
        std::fs::write(repo.join("org/apache/maven/plugins/maven-metadata-central.xml"), "<metadata/>").unwrap();
        for rel in [
            "com/google/guava/guava/33.0.0-jre/guava-33.0.0-jre.jar",
            "org/broken/ghost/maven-metadata-local.xml",
            "org/broken/ghost/1.0/ghost-1.0.jar.lastUpdated",
        ] {
            let p = repo.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, b"").unwrap();
        }

        let options = local_options(&repo, &make_target(PomCompletionKind::ArtifactId, "lib", None, None));
        assert_eq!(options.len(), 1);
        assert_eq!(options[0].label, "lib");
        assert_eq!(options[0].detail.as_deref(), Some("org.example"));
        assert_eq!(options[0].group_id.as_deref(), Some("org.example"));
        assert_eq!(options[0].version.as_deref(), Some("2.0"));

        // Prefix shared with an ancestor group segment (`maven` in `org/apache/maven/maven-core`,
        // `guava` in `com/google/guava/guava`) and group-level `maven-metadata-central.xml` under `plugins`.
        for prefix in ["maven", "maven-"] {
            let maven = local_options(&repo, &make_target(PomCompletionKind::ArtifactId, prefix, None, None));
            let summary: Vec<(&str, Option<&str>, Option<&str>)> =
                maven.iter().map(|o| (o.label.as_str(), o.group_id.as_deref(), o.version.as_deref())).collect();
            assert_eq!(
                summary,
                vec![
                    ("maven-compiler-plugin", Some("org.apache.maven.plugins"), Some("3.8.1")),
                    ("maven-core", Some("org.apache.maven"), Some("4.0.0-rc-5")),
                ],
                "prefix={prefix}"
            );
        }
        let guava = local_options(&repo, &make_target(PomCompletionKind::ArtifactId, "guava", None, None));
        assert_eq!(guava.len(), 1);
        assert_eq!((guava[0].label.as_str(), guava[0].group_id.as_deref()), ("guava", Some("com.google.guava")));

        // Empty prefix (`Ctrl+Space` in empty `<artifactId>`) finds every installed artifact at odd and
        // even depths without emitting phantom group dirs (`plugins`) or `.lastUpdated`-only `ghost`.
        let all = local_options(&repo, &make_target(PomCompletionKind::ArtifactId, "", None, None));
        let all_labels: Vec<&str> = all.iter().map(|o| o.label.as_str()).collect();
        assert_eq!(
            all_labels,
            vec!["guava", "lib", "maven-compiler-plugin", "maven-core", "netty", "org.eclipse.core.runtime"]
        );

        // An unresolved `${...}` groupId must not offer unrelated cross-group artifacts.
        let mut unresolved = make_target(PomCompletionKind::ArtifactId, "lib", None, None);
        unresolved.group_unresolved = true;
        assert!(local_options(&repo, &unresolved).is_empty());

        // Large repository with 500 unrelated artifacts (2,000 dotted version directories):
        // skipping non-matching dotted directories preserves `SCAN_BUDGET` so depth-5 artifacts
        // like `org.apache.maven.plugins:maven-compiler-plugin` are still discovered.
        let large_tmp = tempfile::tempdir().unwrap();
        let large_repo = repo_at_large(large_tmp.path());
        let found =
            local_options(&large_repo, &make_target(PomCompletionKind::ArtifactId, "maven-compiler", None, None));
        assert_eq!(found.len(), 1);
        assert_eq!(
            (found[0].label.as_str(), found[0].group_id.as_deref(), found[0].version.as_deref()),
            ("maven-compiler-plugin", Some("org.apache.maven.plugins"), Some("3.8.1"))
        );
    }

    fn repo_at_large(dir: &Path) -> PathBuf {
        let repo = dir.join("repository");
        for i in 0..500 {
            let art = repo.join(format!("com/big{}/art{i}", i % 10));
            for v in ["1.0.0", "1.1.0", "1.2.0", "2.0.0"] {
                let vd = art.join(v);
                std::fs::create_dir_all(&vd).unwrap();
                std::fs::write(vd.join(format!("art{i}-{v}.jar")), b"").unwrap();
            }
        }
        let target = repo.join("org/apache/maven/plugins/maven-compiler-plugin/3.8.1");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("maven-compiler-plugin-3.8.1.jar"), b"").unwrap();
        repo
    }

    #[test]
    fn managed_options_respect_version_presence_and_management_scope() {
        let managed = vec![
            ManagedCompletionDep {
                group_id: "org.springframework.boot".into(),
                artifact_id: "spring-boot-starter-web".into(),
                dep_type: "jar".into(),
                classifier: None,
                version: Some("3.2.5".into()),
                has_version: true,
            },
            ManagedCompletionDep {
                group_id: "org.springframework.boot".into(),
                artifact_id: "spring-boot-starter-webflux".into(),
                dep_type: "jar".into(),
                classifier: None,
                version: None,
                has_version: false,
            },
            ManagedCompletionDep {
                group_id: "org.springframework.boot".into(),
                artifact_id: "spring-boot-starter-web".into(),
                dep_type: "test-jar".into(),
                classifier: None,
                version: Some("3.2.5".into()),
                has_version: true,
            },
        ];
        let found = managed_options(
            &managed,
            &make_target(PomCompletionKind::ArtifactId, "spring-boot-starter-web", None, None),
        );
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].label, "spring-boot-starter-web");
        assert!(found[0].managed, "entry with <version> is managed");
        assert_eq!(found[1].label, "spring-boot-starter-webflux");
        assert!(!found[1].managed, "versionless <dependencyManagement> entry must not suppress <version>");

        // Inside `<dependencyManagement>` or `<plugin><dependencies>` or with unresolved `<classifier>`,
        // `management_applies` / `qualifier_unresolved` disables managed suggestions.
        let mut in_mgmt = make_target(PomCompletionKind::ArtifactId, "spring-boot-starter-web", None, None);
        in_mgmt.management_applies = false;
        assert!(managed_options(&managed, &in_mgmt).is_empty());

        let plugin_dep = "<project><build><plugins><plugin><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></plugin></plugins></build></project>";
        let t = target(plugin_dep, "<artifactId>spring-boot-starter-web").unwrap();
        assert!(!t.management_applies, "plugin dependencies are not governed by <dependencyManagement>");

        let unresolved_cls = "<project><dependencies><dependency><artifactId>lib</artifactId><classifier>${os.cls}</classifier></dependency></dependencies></project>";
        let t = target(unresolved_cls, "<artifactId>lib").unwrap();
        assert!(t.qualifier_unresolved);
        assert!(managed_options(&managed, &t).is_empty());
    }

    #[test]
    fn local_scan_lists_versions_of_the_artifact_newest_first() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo(tmp.path());
        let options = |typed: &str| {
            local_options(&repo, &make_target(PomCompletionKind::Version, typed, Some("org.example"), Some("lib")))
                .into_iter()
                .map(|o| o.label)
                .collect::<Vec<_>>()
        };
        assert_eq!(options(""), ["2.0", "2.0-beta-1", "1.10", "1.9.1", "1.0"]);
        assert_eq!(options("1."), ["1.10", "1.9.1", "1.0"]);
        // An artifact id with dots is one directory.
        let dotted = local_options(
            &repo,
            &make_target(
                PomCompletionKind::Version,
                "",
                Some("org.eclipse.platform"),
                Some("org.eclipse.core.runtime"),
            ),
        );
        assert_eq!(dotted.into_iter().map(|o| o.label).collect::<Vec<_>>(), ["3.31.0"]);
    }

    #[test]
    fn a_poms_text_cannot_walk_out_of_the_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo(tmp.path());
        for group in ["../../etc", "..", "org/../.."] {
            let options = local_options(&repo, &make_target(PomCompletionKind::ArtifactId, "", Some(group), None));
            assert!(options.is_empty(), "{group}");
        }
    }

    #[test]
    fn the_scan_stops_at_the_option_cap() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repository");
        for i in 0..MAX_GROUP_OPTIONS + 10 {
            let group = repo.join(format!("com/example/g{i}"));
            std::fs::create_dir_all(group.join("art/1.0")).unwrap();
            std::fs::write(group.join("art/1.0/art-1.0.jar"), b"").unwrap();
        }
        let options = local_options(&repo, &make_target(PomCompletionKind::GroupId, "", None, None));
        assert_eq!(options.len(), MAX_GROUP_OPTIONS);
    }

    #[test]
    fn maven_version_order() {
        let mut versions = ["2.0", "1.0", "2.0-beta-1", "2.0-alpha-2", "1.10", "1.9.1", "4.0.0-rc-5", "4.0.0-rc-13"];
        versions.sort_by(|a, b| compare_versions(a, b));
        assert_eq!(versions, ["1.0", "1.9.1", "1.10", "2.0-alpha-2", "2.0-beta-1", "2.0", "4.0.0-rc-5", "4.0.0-rc-13"]);
    }
}
