//! Gradle version catalogs (gradle/libs.versions.toml and other *.versions.toml):
//! the version positions the editor can complete and update, including shared
//! version references, shorthand coordinates and plugin marker coordinates.
use super::maven::compare_versions;
use super::{DependencyUpdate, ManifestDependency};
use std::cmp::Ordering;
use std::path::Path;
use toml_edit::{Document, Item, TableLike};

const PLUGIN_MARKER_SUFFIX: &str = ".gradle.plugin";

#[derive(Clone, Debug, PartialEq, Eq)]
struct VersionSite {
    value: String,
    from: u32,
    to: u32,
}

struct CatalogVersion {
    package: String,
    version: VersionSite,
}

/// The version positions of the catalog's libraries and plugins. A shared
/// version reference is reported once, at its [versions] value.
pub fn dependencies(text: &str) -> Vec<ManifestDependency> {
    let Ok(doc) = text.parse::<Document<String>>() else { return Vec::new() };
    let versions = doc.get("versions").and_then(Item::as_table_like);
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push = |dependency: CatalogVersion| {
        if seen.insert((dependency.version.from, dependency.version.to)) {
            out.push(ManifestDependency {
                package: dependency.package,
                requirement: dependency.version.value,
                from: dependency.version.from,
                to: dependency.version.to,
            });
        }
    };
    if let Some(libraries) = doc.get("libraries").and_then(Item::as_table_like) {
        for (_, item) in libraries.iter() {
            if let Some(dependency) = library(text, versions, item) {
                push(dependency);
            }
        }
    }
    if let Some(plugins) = doc.get("plugins").and_then(Item::as_table_like) {
        for (_, item) in plugins.iter() {
            if let Some(dependency) = plugin(text, versions, item) {
                push(dependency);
            }
        }
    }
    out.sort_unstable_by_key(|d| d.from);
    out
}

/// Which coordinate field of a catalog library the caret is completing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompletionKind {
    Module,
    Group,
    Name,
}

/// A coordinate field at the caret: its value span, typed prefix and sibling group.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompletionTarget {
    pub from: u32,
    pub to: u32,
    pub typed: String,
    pub kind: CompletionKind,
    pub group: Option<String>,
}

/// The module, group or name string of a libraries entry containing the caret.
pub fn completion_target(text: &str, offset: u32) -> Option<CompletionTarget> {
    let Ok(doc) = text.parse::<Document<String>>() else { return None };
    let libraries = doc.get("libraries").and_then(Item::as_table_like)?;
    let caret = byte_at_utf16(text, offset);
    for (_, item) in libraries.iter() {
        let Some(table) = item.as_table_like() else { continue };
        for (field, kind) in
            [("module", CompletionKind::Module), ("group", CompletionKind::Group), ("name", CompletionKind::Name)]
        {
            let Some(value_item) = table.get(field) else { continue };
            let Some((start, end)) = string_content_span(text, value_item) else { continue };
            if caret < start || caret > end {
                continue;
            }
            let typed = text.get(start..caret)?.to_owned();
            let group = match kind {
                CompletionKind::Module => {
                    typed.split_once(':').map(|(group, _)| group.to_owned()).filter(|group| !group.is_empty())
                }
                CompletionKind::Name => table.get("group").and_then(Item::as_str).map(str::to_owned),
                CompletionKind::Group => None,
            };
            return Some(CompletionTarget { from: utf16(text, start), to: utf16(text, end), typed, kind, group });
        }
    }
    None
}

fn string_content_span(text: &str, item: &Item) -> Option<(usize, usize)> {
    item.as_str()?;
    let span = item.span()?;
    let raw = text.get(span.clone())?;
    let delimiter = if raw.starts_with("\"\"\"") || raw.starts_with("'''") { 3 } else { 1 };
    if raw.len() < delimiter * 2 {
        return None;
    }
    Some((span.start + delimiter, span.end - delimiter))
}

fn string_site(text: &str, item: &Item) -> Option<(String, usize, usize)> {
    let value = item.as_str()?;
    let (start, end) = string_content_span(text, item)?;
    Some((value.to_owned(), start, end))
}

fn byte_at_utf16(text: &str, offset: u32) -> usize {
    let mut seen = 0u32;
    for (byte, c) in text.char_indices() {
        if seen >= offset {
            return byte;
        }
        seen += c.len_utf16() as u32;
    }
    text.len()
}

fn library(text: &str, versions: Option<&dyn TableLike>, item: &Item) -> Option<CatalogVersion> {
    if let Some(raw) = item.as_str() {
        let (package, version) = shorthand(text, item, raw, true)?;
        return Some(CatalogVersion { package, version });
    }
    let table = item.as_table_like()?;
    let package = if let Some(module) = table.get("module").and_then(Item::as_str) {
        if module.matches(':').count() != 1 || module.starts_with(':') || module.ends_with(':') {
            return None;
        }
        module.to_owned()
    } else {
        let group = table.get("group").and_then(Item::as_str)?;
        let name = table.get("name").and_then(Item::as_str)?;
        format!("{group}:{name}")
    };
    let version = resolve_version(text, versions, table.get("version")?)?;
    Some(CatalogVersion { package, version })
}

fn plugin(text: &str, versions: Option<&dyn TableLike>, item: &Item) -> Option<CatalogVersion> {
    let (id, version) = if let Some(raw) = item.as_str() {
        shorthand(text, item, raw, false)?
    } else {
        let table = item.as_table_like()?;
        let id = table.get("id").and_then(Item::as_str)?;
        let version = resolve_version(text, versions, table.get("version")?)?;
        (id.to_owned(), version)
    };
    Some(CatalogVersion { package: format!("{id}:{id}{PLUGIN_MARKER_SUFFIX}"), version })
}

/// A shorthand coordinate "group:name:version" (library) or "id:version" (plugin).
fn shorthand(text: &str, item: &Item, raw: &str, library: bool) -> Option<(String, VersionSite)> {
    let (prefix, version) = raw.rsplit_once(':')?;
    let valid = if library {
        let (group, name) = prefix.split_once(':')?;
        !group.is_empty() && !name.is_empty() && !name.contains(':')
    } else {
        !prefix.is_empty() && !prefix.contains(':')
    };
    if !valid || version.is_empty() {
        return None;
    }
    let (_, content_start, content_end) = string_site(text, item)?;
    let content = text.get(content_start..content_end)?;
    if !content.ends_with(version) {
        return None;
    }
    let start = content_end - version.len();
    Some((
        prefix.to_owned(),
        VersionSite { value: version.to_owned(), from: utf16(text, start), to: utf16(text, content_end) },
    ))
}

fn resolve_version(text: &str, versions: Option<&dyn TableLike>, item: &Item) -> Option<VersionSite> {
    if let Some(site) = scalar_site(text, item) {
        return Some(site);
    }
    let table = item.as_table_like()?;
    if let Some(reference) = table.get("ref") {
        let name = reference.as_str()?;
        let entry = versions?.iter().find(|(key, _)| alias_key(key) == alias_key(name))?.1;
        return scalar_or_rich(text, entry);
    }
    scalar_or_rich(text, item)
}

/// A rich version's editable value: prefer, then require, then a simple strictly.
fn scalar_or_rich(text: &str, item: &Item) -> Option<VersionSite> {
    if let Some(site) = scalar_site(text, item) {
        return Some(site);
    }
    let table = item.as_table_like()?;
    for field in ["prefer", "require", "strictly"] {
        let Some(value_item) = table.get(field) else { continue };
        let value = value_item.as_str()?;
        if field == "strictly" && value.chars().any(|c| matches!(c, '[' | ']' | '(' | ')' | ',')) {
            continue;
        }
        return scalar_site(text, value_item);
    }
    None
}

/// A string value and the UTF-16 offsets of its contents, excluding quotes.
fn scalar_site(text: &str, item: &Item) -> Option<VersionSite> {
    let (value, start, end) = string_site(text, item)?;
    Some(VersionSite { value, from: utf16(text, start), to: utf16(text, end) })
}

fn alias_key(name: &str) -> String {
    name.chars().map(|c| if c == '-' || c == '_' { '.' } else { c }).collect()
}

fn utf16(text: &str, byte: usize) -> u32 {
    text[..byte].encode_utf16().count() as u32
}

/// The compatibility channel suffix of a version, e.g. `-0.6.x-compat`.
fn compat_channel(version: &str) -> Option<&str> {
    if !version.to_ascii_lowercase().ends_with("-compat") {
        return None;
    }
    let end = version.char_indices().find(|(_, c)| !c.is_ascii_digit() && *c != '.').map(|(i, _)| i)?;
    version[end..].starts_with('-').then_some(&version[end..])
}

/// Published versions in the same compatibility channel as the current version:
/// normal releases never mix with `-0.6.x-compat`-style compatibility releases.
pub fn compatible_versions(requirement: &str, versions: &[String]) -> Vec<String> {
    let current = compat_channel(requirement.trim());
    versions
        .iter()
        .filter(|version| match (current, compat_channel(version)) {
            (Some(want), Some(got)) => got.eq_ignore_ascii_case(want),
            (Some(_), None) | (None, Some(_)) => false,
            (None, None) => true,
        })
        .cloned()
        .collect()
}

/// Versions already present in the local Maven repository and Gradle user-home cache.
pub fn local_versions(maven_repo: Option<&Path>, gradle_home: Option<&Path>, package: &str) -> Vec<String> {
    let Some((group, artifact)) = package.split_once(':') else { return Vec::new() };
    if artifact.contains(':') {
        return Vec::new();
    }
    let mut out = Vec::new();
    if let Some(repo) = maven_repo
        && group.split('.').all(valid_segment)
        && valid_segment(artifact)
    {
        let dir = group.split('.').fold(repo.to_path_buf(), |path, part| path.join(part)).join(artifact);
        collect_versions(&dir, &mut out);
    }
    if let Some(home) = gradle_home
        && valid_segment(group)
        && valid_segment(artifact)
    {
        collect_versions(&home.join("caches/modules-2/files-2.1").join(group).join(artifact), &mut out);
    }
    out.sort_by(|a, b| compare_versions(b, a));
    out.dedup();
    out
}

fn valid_segment(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn collect_versions(dir: &Path, out: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            continue;
        }
        let Ok(name) = entry.file_name().into_string() else { continue };
        if !name.is_empty()
            && name != "."
            && name != ".."
            && name.len() <= 100
            && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '+'))
        {
            out.push(name);
        }
    }
}

/// The newest release newer than the current version, following Android Lint's
/// rule of not jumping to previews unless the current version is already one.
pub fn update(requirement: &str, versions: &[String]) -> Option<DependencyUpdate> {
    let current = requirement.trim();
    if current.is_empty() || current.chars().any(|c| matches!(c, '[' | ']' | '(' | ')' | ',' | '*' | '+' | ' ')) {
        return None;
    }
    let versions = compatible_versions(current, versions);
    let allow_preview = is_preview(current);
    let guava_suffix = if current.ends_with("-jre") {
        Some("-jre")
    } else if current.ends_with("-android") {
        Some("-android")
    } else {
        None
    };
    let latest = versions
        .iter()
        .filter(|v| !v.is_empty() && v.len() <= 100)
        .filter(|v| allow_preview || !is_preview(v.as_str()))
        .filter(|v| is_date(current) || !is_date(v))
        .filter(|v| match guava_suffix {
            Some(suffix) => v.ends_with(suffix),
            None => !v.ends_with("-jre") && !v.ends_with("-android"),
        })
        .filter(|v| compare_versions(v.as_str(), current) == Ordering::Greater)
        .max_by(|a, b| compare_versions(a.as_str(), b.as_str()))?;
    Some(DependencyUpdate { latest: latest.to_owned(), replacement: latest.to_owned() })
}

/// An early release numbered by its date (`commons-io:20030203.000550`), which sorts after the
/// numbered releases that followed it.
fn is_date(version: &str) -> bool {
    let first = version.split(['.', '-']).next().unwrap_or("");
    first.len() == 8
        && first.bytes().all(|b| b.is_ascii_digit())
        && (first.starts_with("19") || first.starts_with("20"))
}

fn is_preview(version: &str) -> bool {
    version.split(|c: char| !c.is_ascii_alphanumeric()).filter(|t| !t.is_empty()).any(|t| {
        let token = t.to_ascii_lowercase();
        let qualifier = token.trim_end_matches(|c: char| c.is_ascii_digit());
        matches!(
            qualifier,
            "alpha" | "beta" | "rc" | "cr" | "m" | "milestone" | "preview" | "eap" | "snapshot" | "dev" | "canary"
        )
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RepositoryKind {
    Google,
    MavenCentral,
    PluginPortal,
    MavenLocal,
    Maven { url: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GroupFilter {
    pub group: String,
    pub subgroups: bool,
    pub regex: bool,
}

impl GroupFilter {
    fn matches(&self, group: &str) -> bool {
        if self.regex {
            return regex::Regex::new(&self.group).is_ok_and(|expression| expression.is_match(group));
        }
        group == self.group || (self.subgroups && group.starts_with(&format!("{}.", self.group)))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GradleRepository {
    pub kind: RepositoryKind,
    pub include_groups: Vec<GroupFilter>,
    pub exclude_groups: Vec<GroupFilter>,
}

impl GradleRepository {
    pub fn matches(&self, group: &str) -> bool {
        let included = self.include_groups.is_empty() || self.include_groups.iter().any(|filter| filter.matches(group));
        included && !self.exclude_groups.iter().any(|filter| filter.matches(group))
    }
}

/// Exclusive filters are not ordinary content filters. In particular, a group
/// can be excluded from earlier public repositories even when its exclusive
/// repository is unavailable or cannot be resolved without executing Gradle.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct ExclusiveContent {
    groups: Option<Vec<GroupFilter>>,
    repositories: Vec<GradleRepository>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RepositorySet {
    pub plugins: Vec<GradleRepository>,
    pub libraries: Vec<GradleRepository>,
    plugin_exclusive: Vec<ExclusiveContent>,
    library_exclusive: Vec<ExclusiveContent>,
    plugin_declared: bool,
    library_declared: bool,
}

impl RepositorySet {
    /// Public coordinate searches must use the same exact-group routing as
    /// version lookup. Apply this before reading a cache or issuing a query.
    pub fn catalog_public_group_allowed(&self, group: &str, source: &RepositoryKind) -> bool {
        self.repositories_for(group, false)
            .is_none_or(|repositories| repositories.iter().any(|repo| &repo.kind == source))
    }

    /// A prefix isn't yet a coordinate. Even a partial exclusive group is
    /// sensitive, and static regex/unknown filters cannot prove disjointness.
    /// Prefer local completion until a non-conflicting prefix or exact
    /// group is available.
    pub fn catalog_public_prefix_allowed(&self, prefix: &str, source: &RepositoryKind) -> bool {
        let overlaps = |filter: &GroupFilter| {
            filter.regex || filter.group.starts_with(prefix) || prefix.starts_with(&format!("{}.", filter.group))
        };
        if self
            .library_exclusive
            .iter()
            .any(|rule| rule.groups.as_ref().is_none_or(|groups| groups.iter().any(overlaps)))
        {
            return false;
        }
        if !self.library_declared && self.libraries.is_empty() && self.library_exclusive.is_empty() {
            return true;
        }
        self.libraries.iter().any(|repo| {
            &repo.kind == source
                && (repo.include_groups.is_empty()
                    || repo.include_groups.iter().any(|filter| {
                        !filter.regex
                            && (filter.group.starts_with(prefix)
                                || (filter.subgroups && prefix.starts_with(&format!("{}.", filter.group))))
                    }))
                && !repo.exclude_groups.iter().any(overlaps)
        })
    }

    /// None means no declared repositories (the usual defaults may be used).
    /// Some(empty) means there is a declaration but no safely usable remote
    /// route. Apply this selection *before* consulting a repository cache.
    pub fn repositories_for(&self, group: &str, plugin_marker: bool) -> Option<Vec<&GradleRepository>> {
        let (declared, exclusive, has_declaration) = if plugin_marker {
            (&self.plugins, &self.plugin_exclusive, self.plugin_declared)
        } else {
            (&self.libraries, &self.library_exclusive, self.library_declared)
        };
        if exclusive.iter().any(|rule| rule.groups.is_none()) {
            return Some(Vec::new());
        }
        let mut matching = exclusive.iter().filter(|rule| {
            rule.groups.as_ref().is_some_and(|groups| {
                groups.iter().any(|filter| {
                    if filter.regex {
                        // Gradle's regex group filter matches the whole group.
                        regex::Regex::new(&format!(r"\A(?:{})\z", filter.group)).is_ok_and(|re| re.is_match(group))
                    } else {
                        filter.matches(group)
                    }
                })
            })
        });
        if let Some(rule) = matching.next() {
            // Do not guess how overlapping independent declarations resolve.
            if matching.next().is_some() {
                return Some(Vec::new());
            }
            return Some(rule.repositories.iter().filter(|repo| repo.matches(group)).collect());
        }
        if !has_declaration && declared.is_empty() && exclusive.is_empty() {
            None
        } else {
            Some(declared.iter().filter(|repo| repo.matches(group)).collect())
        }
    }
}

fn is_ident(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn mask_source(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut mask = bytes.to_vec();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'/' && index + 1 < bytes.len() && bytes[index + 1] == b'/' {
            while index < bytes.len() && bytes[index] != b'\n' {
                mask[index] = b' ';
                index += 1;
            }
        } else if bytes[index] == b'/' && index + 1 < bytes.len() && bytes[index + 1] == b'*' {
            mask[index] = b' ';
            mask[index + 1] = b' ';
            index += 2;
            while index < bytes.len() {
                if bytes[index] == b'*' && index + 1 < bytes.len() && bytes[index + 1] == b'/' {
                    mask[index] = b' ';
                    mask[index + 1] = b' ';
                    index += 2;
                    break;
                }
                mask[index] = b' ';
                index += 1;
            }
        } else if bytes[index] == b'"' || bytes[index] == b'\'' {
            let quote = bytes[index];
            let triple = index + 2 < bytes.len() && bytes[index + 1] == quote && bytes[index + 2] == quote;
            let width = if triple { 3 } else { 1 };
            for offset in 0..width {
                mask[index + offset] = b' ';
            }
            index += width;
            while index < bytes.len() {
                if triple
                    && index + 2 < bytes.len()
                    && bytes[index] == quote
                    && bytes[index + 1] == quote
                    && bytes[index + 2] == quote
                {
                    for offset in 0..3 {
                        mask[index + offset] = b' ';
                    }
                    index += 3;
                    break;
                }
                if !triple && bytes[index] == quote {
                    mask[index] = b' ';
                    index += 1;
                    break;
                }
                if bytes[index] == b'\\' {
                    mask[index] = b' ';
                    index += 1;
                    if index < bytes.len() {
                        mask[index] = b' ';
                        index += 1;
                    }
                    continue;
                }
                mask[index] = b' ';
                index += 1;
            }
        } else {
            index += 1;
        }
    }
    mask
}

fn find_ident(mask: &[u8], ident: &str, from: usize, end: usize) -> Option<usize> {
    let needle = ident.as_bytes();
    let limit = end.min(mask.len());
    let mut index = from;
    while index + needle.len() <= limit {
        if &mask[index..index + needle.len()] == needle
            && (index == 0 || !is_ident(mask[index - 1]))
            && (index + needle.len() == mask.len() || !is_ident(mask[index + needle.len()]))
        {
            return Some(index);
        }
        index += 1;
    }
    None
}

fn matching_close(mask: &[u8], open: usize, open_byte: u8, close_byte: u8, end: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (index, &byte) in mask.iter().enumerate().take(end).skip(open) {
        if byte == open_byte {
            depth += 1;
        } else if byte == close_byte {
            depth = depth.checked_sub(1)?;
            if depth == 0 {
                return Some(index);
            }
        }
    }
    None
}

fn skip_space(mask: &[u8], mut index: usize) -> usize {
    while index < mask.len() && mask[index].is_ascii_whitespace() {
        index += 1;
    }
    index
}

fn named_blocks(_text: &str, mask: &[u8], keyword: &str, from: usize, end: usize) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut position = from;
    while let Some(start) = find_ident(mask, keyword, position, end) {
        let after = skip_space(mask, start + keyword.len());
        if mask.get(after) == Some(&b'{')
            && let Some(close) = matching_close(mask, after, b'{', b'}', end)
        {
            out.push((after + 1, close));
            position = close + 1;
        } else {
            position = after.max(start + keyword.len());
        }
    }
    out
}

fn quoted_strings(text: &str, from: usize, to: usize) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut index = from;
    while index < to.min(bytes.len()) {
        if bytes[index] == b'"' || bytes[index] == b'\'' {
            let quote = bytes[index];
            index += 1;
            let start = index;
            while index < bytes.len() && bytes[index] != quote {
                if bytes[index] == b'\\' {
                    index += 1;
                }
                index += 1;
            }
            if index < to.min(bytes.len()) && index >= start {
                let raw = &text[start..index.min(text.len())];
                out.push(raw.replace("\\\\", "\\").replace("\\\"", "\"").replace("\\'", "'"));
            }
            index += 1;
        } else {
            index += 1;
        }
    }
    out
}

fn url_from(text: &str, from: usize, to: usize) -> Option<String> {
    quoted_strings(text, from, to)
        .into_iter()
        .find(|value| value.starts_with("https://") || value.starts_with("http://"))
        .map(|url| url.trim_end_matches('/').to_owned())
}

fn group_filters(text: &str, keywords: &[(&str, bool, bool)]) -> Vec<GroupFilter> {
    let mask = mask_source(text);
    let mut out = Vec::new();
    for (keyword, subgroups, regex) in keywords {
        let mut position = 0;
        while let Some(start) = find_ident(&mask, keyword, position, text.len()) {
            let mut after = skip_space(&mask, start + keyword.len());
            if mask.get(after) == Some(&b'(')
                && let Some(close) = matching_close(&mask, after, b'(', b')', text.len())
            {
                for group in quoted_strings(text, after + 1, close) {
                    if !group.is_empty()
                        && !out.iter().any(|filter: &GroupFilter| {
                            filter.group == group && filter.subgroups == *subgroups && filter.regex == *regex
                        })
                    {
                        out.push(GroupFilter { group, subgroups: *subgroups, regex: *regex });
                    }
                }
                after = close + 1;
            }
            position = after.max(start + keyword.len());
        }
    }
    out
}

// A narrow static reader for exclusiveContent. Unlike the permissive ordinary
// repository parser, unrecognized selectors must never imply a public fallback.
fn policy_trivia(text: &str, mut index: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    loop {
        while bytes.get(index).is_some_and(|b| b.is_ascii_whitespace() || *b == b';') {
            index += 1;
        }
        if bytes.get(index..index + 2) == Some(b"//") {
            index = text[index..].find('\n').map_or(text.len(), |end| index + end + 1);
        } else if bytes.get(index..index + 2) == Some(b"/*") {
            index += 2;
            index += text[index..].find("*/")? + 2;
        } else {
            return Some(index);
        }
    }
}

fn policy_ident(text: &str, start: usize) -> Option<(&str, usize)> {
    let mut end = start;
    while text.as_bytes().get(end).is_some_and(|b| is_ident(*b)) {
        end += 1;
    }
    (end > start).then(|| (&text[start..end], end))
}

fn policy_literal(text: &str, start: usize) -> Option<(String, usize)> {
    let quote = *text.as_bytes().get(start)?;
    if quote != b'\'' && quote != b'"' {
        return None;
    }
    let mut index = start + 1;
    let mut value = Vec::new();
    while let Some(&byte) = text.as_bytes().get(index) {
        index += 1;
        if byte == quote {
            return Some((String::from_utf8(value).ok()?, index));
        }
        if byte == b'\\' {
            let escaped = *text.as_bytes().get(index)?;
            if escaped != b'\\' && escaped != quote {
                return None;
            }
            value.push(escaped);
            index += 1;
        } else if byte == b'$' || byte == b'\n' || byte == b'\r' {
            // No interpolation, multiline literals, or evaluated expressions.
            return None;
        } else {
            value.push(byte);
        }
    }
    None
}

fn simple_group_regex(pattern: &str) -> bool {
    // Static common group patterns with equivalent ASCII semantics in Java
    // and Rust. Other regex dialect constructs can fail closed rather than
    // silently widening the permitted repository set.
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if !matches!(chars.next(), Some('.' | '-' | '_' | '\\')) {
                return false;
            }
        } else if !c.is_ascii_alphanumeric() && !".-_*+?()|".contains(c) {
            return false;
        }
    }
    !pattern.contains("(?") && regex::Regex::new(&format!(r"\A(?:{pattern})\z")).is_ok()
}

fn exclusive_groups(text: &str) -> Option<Vec<GroupFilter>> {
    let mut index = policy_trivia(text, 0)?;
    let mut groups = Vec::new();
    while index < text.len() {
        let (name, after) = policy_ident(text, index)?;
        let (subgroups, regex) = match name {
            "includeGroup" => (false, false),
            "includeGroupAndSubgroups" => (true, false),
            "includeGroupByRegex" => (false, true),
            // Module/version filters, dynamic expressions, and new DSL forms
            // cannot safely be approximated by a group-only selector.
            _ => return None,
        };
        index = policy_trivia(text, after)?;
        let parenthesized = text.as_bytes().get(index) == Some(&b'(');
        if parenthesized {
            index = policy_trivia(text, index + 1)?;
        }
        let (group, after) = policy_literal(text, index)?;
        if group.is_empty() || (regex && !simple_group_regex(&group)) {
            return None;
        }
        index = policy_trivia(text, after)?;
        if parenthesized {
            if text.as_bytes().get(index) != Some(&b')') {
                return None;
            }
            index = policy_trivia(text, index + 1)?;
        }
        groups.push(GroupFilter { group, subgroups, regex });
    }
    (!groups.is_empty()).then_some(groups)
}

fn exclusive_repository(text: &str) -> Option<GradleRepository> {
    let index = policy_trivia(text, 0)?;
    let (name, after) = policy_ident(text, index)?;
    let mut index = policy_trivia(text, after)?;
    let kind = match name {
        "mavenCentral" | "google" | "gradlePluginPortal" | "mavenLocal" => {
            if text.as_bytes().get(index) != Some(&b'(') {
                return None;
            }
            index = policy_trivia(text, index + 1)?;
            if text.as_bytes().get(index) != Some(&b')') {
                return None;
            }
            index = policy_trivia(text, index + 1)?;
            match name {
                "mavenCentral" => RepositoryKind::MavenCentral,
                "google" => RepositoryKind::Google,
                "gradlePluginPortal" => RepositoryKind::PluginPortal,
                _ => RepositoryKind::MavenLocal,
            }
        }
        "maven" => {
            if text.as_bytes().get(index) != Some(&b'{') {
                return None;
            }
            index = policy_trivia(text, index + 1)?;
            let (property, after) = policy_ident(text, index)?;
            if property != "url" {
                return None;
            }
            index = policy_trivia(text, after)?;
            if text.as_bytes().get(index) != Some(&b'=') {
                return None;
            }
            index = policy_trivia(text, index + 1)?;
            let uri = text[index..].starts_with("uri") && policy_ident(text, index)?.0 == "uri";
            if uri {
                index = policy_trivia(text, index + 3)?;
                if text.as_bytes().get(index) != Some(&b'(') {
                    return None;
                }
                index = policy_trivia(text, index + 1)?;
            }
            let (url, after) = policy_literal(text, index)?;
            index = policy_trivia(text, after)?;
            if uri {
                if text.as_bytes().get(index) != Some(&b')') {
                    return None;
                }
                index = policy_trivia(text, index + 1)?;
            }
            if text.as_bytes().get(index) != Some(&b'}') {
                return None;
            }
            index = policy_trivia(text, index + 1)?;
            if !(url.starts_with("https://") || url.starts_with("http://"))
                || url.contains(['@', '?', '#', '\\'])
                || url.chars().any(char::is_whitespace)
            {
                return None;
            }
            RepositoryKind::Maven { url: url.trim_end_matches('/').to_owned() }
        }
        _ => return None,
    };
    if index != text.len() {
        return None;
    }
    Some(GradleRepository { kind, include_groups: Vec::new(), exclude_groups: Vec::new() })
}

fn exclusive_content(text: &str) -> ExclusiveContent {
    fn parse(text: &str) -> Option<ExclusiveContent> {
        let mask = mask_source(text);
        let mut index = policy_trivia(text, 0)?;
        let mut groups = None;
        let mut repositories = None;
        while index < text.len() {
            let (name, after) = policy_ident(text, index)?;
            index = policy_trivia(text, after)?;
            let open = *text.as_bytes().get(index)?;
            let close_byte = match open {
                b'{' => b'}',
                b'(' => b')',
                _ => return None,
            };
            let close = matching_close(&mask, index, open, close_byte, text.len())?;
            let body = &text[index + 1..close];
            match name {
                "filter" if open == b'{' && groups.is_none() => groups = Some(exclusive_groups(body)?),
                "forRepository" | "forRepositories" if repositories.is_none() => {
                    // Named/dynamic repositories or unsupported repository
                    // content may not be resolvable statically. Keep the
                    // filter, but omit remote lookup for matching coordinates.
                    repositories = Some(if name == "forRepository" && open == b'{' {
                        exclusive_repository(body).into_iter().collect()
                    } else {
                        Vec::new()
                    });
                }
                _ => return None,
            }
            index = policy_trivia(text, close + 1)?;
        }
        Some(ExclusiveContent { groups, repositories: repositories.unwrap_or_default() })
    }
    parse(text).unwrap_or_default()
}

fn parse_repository_body(
    text: &str,
    mask: &[u8],
    range: (usize, usize),
    exclusive: &mut Vec<ExclusiveContent>,
) -> Vec<GradleRepository> {
    let (start, end) = range;
    let mut out = Vec::new();
    let exclusive_before = exclusive.len();
    let mut index = start;
    while index < end {
        if mask[index] == b'{'
            && let Some(close) = matching_close(mask, index, b'{', b'}', end)
            && find_ident(mask, "exclusiveContent", index + 1, close).is_some()
        {
            // An unbound block (for example after a conditional call) is
            // not a proven repository declaration.
            exclusive.push(ExclusiveContent::default());
            index = close + 1;
            continue;
        }
        if !is_ident(mask[index]) {
            index += 1;
            continue;
        }
        let word_start = index;
        while index < end && is_ident(mask[index]) {
            index += 1;
        }
        let word = &text[word_start..index];
        let after = skip_space(mask, index);
        let open = mask.get(after).copied();
        if word == "exclusiveContent" {
            if open == Some(b'{')
                && let Some(close) = matching_close(mask, after, b'{', b'}', end)
            {
                exclusive.push(exclusive_content(&text[after + 1..close]));
                index = close + 1;
            } else {
                exclusive.push(ExclusiveContent::default());
            }
            continue;
        }
        let (body, next) = if open == Some(b'{') {
            let Some(close) = matching_close(mask, after, b'{', b'}', end) else { continue };
            ((after + 1, close), close + 1)
        } else if open == Some(b'(') {
            let Some(close) = matching_close(mask, after, b'(', b')', end) else { continue };
            ((after + 1, close), close + 1)
        } else {
            ((after, after), after)
        };
        let (kind, filters) = match word {
            "google" => (Some(RepositoryKind::Google), true),
            "mavenCentral" => (Some(RepositoryKind::MavenCentral), true),
            "gradlePluginPortal" => (Some(RepositoryKind::PluginPortal), true),
            "mavenLocal" => (Some(RepositoryKind::MavenLocal), false),
            "maven" => {
                let Some(url) = url_from(text, body.0, body.1) else {
                    index = next;
                    continue;
                };
                (Some(RepositoryKind::Maven { url }), true)
            }
            _ => (None, false),
        };
        index = next;
        let Some(kind) = kind else { continue };
        let (include_groups, exclude_groups) = if filters {
            (
                group_filters(
                    &text[body.0..body.1],
                    &[
                        ("includeGroupAndSubgroups", true, false),
                        ("includeGroup", false, false),
                        ("includeGroupByRegex", false, true),
                    ],
                ),
                group_filters(
                    &text[body.0..body.1],
                    &[
                        ("excludeGroupAndSubgroups", true, false),
                        ("excludeGroup", false, false),
                        ("excludeGroupByRegex", false, true),
                    ],
                ),
            )
        } else {
            (Vec::new(), Vec::new())
        };
        let repository = GradleRepository { kind, include_groups, exclude_groups };
        if !out.contains(&repository) {
            out.push(repository);
        }
    }
    // A conditional, helper, or other unsupported nested declaration may
    // have been skipped by the lightweight repository parser. Do not turn an
    // observed but unparsed exclusive declaration into a public fallback.
    let mut position = start;
    let mut declarations = 0;
    while let Some(found) = find_ident(mask, "exclusiveContent", position, end) {
        declarations += 1;
        position = found + "exclusiveContent".len();
    }
    if declarations > exclusive.len() - exclusive_before {
        exclusive.push(ExclusiveContent::default());
    }
    out
}

fn push_repositories(out: &mut Vec<GradleRepository>, repositories: Vec<GradleRepository>) {
    for repository in repositories {
        if !out.contains(&repository) {
            out.push(repository);
        }
    }
}

fn exclusive_positions(mask: &[u8], from: usize, to: usize) -> Vec<usize> {
    let mut positions = Vec::new();
    let mut cursor = from;
    while let Some(position) = find_ident(mask, "exclusiveContent", cursor, to) {
        positions.push(position);
        cursor = position + "exclusiveContent".len();
    }
    positions
}

pub fn repository_set(settings: &str, build: &str) -> RepositorySet {
    let mut out = RepositorySet::default();
    let settings_mask = mask_source(settings);
    let mut settings_scoped = std::collections::HashSet::new();
    for management in named_blocks(settings, &settings_mask, "pluginManagement", 0, settings.len()) {
        for repositories in named_blocks(settings, &settings_mask, "repositories", management.0, management.1) {
            out.plugin_declared = true;
            settings_scoped.extend(exclusive_positions(&settings_mask, repositories.0, repositories.1));
            push_repositories(
                &mut out.plugins,
                parse_repository_body(settings, &settings_mask, repositories, &mut out.plugin_exclusive),
            );
        }
    }
    for management in named_blocks(settings, &settings_mask, "dependencyResolutionManagement", 0, settings.len()) {
        for repositories in named_blocks(settings, &settings_mask, "repositories", management.0, management.1) {
            out.library_declared = true;
            settings_scoped.extend(exclusive_positions(&settings_mask, repositories.0, repositories.1));
            push_repositories(
                &mut out.libraries,
                parse_repository_body(settings, &settings_mask, repositories, &mut out.library_exclusive),
            );
        }
    }
    let build_mask = mask_source(build);
    let mut build_scoped = std::collections::HashSet::new();
    let buildscript = named_blocks(build, &build_mask, "buildscript", 0, build.len());
    for repositories in named_blocks(build, &build_mask, "repositories", 0, build.len()) {
        build_scoped.extend(exclusive_positions(&build_mask, repositories.0, repositories.1));
        let inside_buildscript =
            buildscript.iter().any(|(start, end)| repositories.0 >= *start && repositories.1 <= *end);
        if inside_buildscript {
            out.plugin_declared = true;
            push_repositories(
                &mut out.plugins,
                parse_repository_body(build, &build_mask, repositories, &mut out.plugin_exclusive),
            );
        } else {
            out.library_declared = true;
            push_repositories(
                &mut out.libraries,
                parse_repository_body(build, &build_mask, repositories, &mut out.library_exclusive),
            );
        }
    }
    if exclusive_positions(&settings_mask, 0, settings.len()).iter().any(|p| !settings_scoped.contains(p))
        || exclusive_positions(&build_mask, 0, build.len()).iter().any(|p| !build_scoped.contains(p))
    {
        // Observed exclusive DSL outside the recognized blocks has unknown
        // scope. Never infer a public default for either scope.
        out.plugin_exclusive.push(ExclusiveContent::default());
        out.library_exclusive.push(ExclusiveContent::default());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slice(text: &str, from: u32, to: u32) -> String {
        let units: Vec<u16> = text.encode_utf16().collect();
        String::from_utf16(&units[from as usize..to as usize]).unwrap()
    }

    #[test]
    fn reads_libraries_plugins_references_and_shorthand_spans() {
        let text = "# 中文\n[versions]\nkotlin = \"2.0.21\"\nkotlinPlugin = \"2.0.22\"\njackson = { strictly = \"[2.17, 2.19[\", prefer = \"2.18.2\" }\n\n[libraries]\nstdlib = { module = \"org.jetbrains.kotlin:kotlin-stdlib\", version.ref = \"kotlin\" }\nstdlib-jdk8 = { module = \"org.jetbrains.kotlin:kotlin-stdlib-jdk8\", version.ref = \"kotlin\" }\njackson-module = { group = \"com.fasterxml.jackson.core\", name = \"jackson-databind\", version.ref = \"jackson\" }\nguava = \"com.google.guava:guava:33.3.1-jre\"\n\n[plugins]\nkotlin-jvm = { id = \"org.jetbrains.kotlin.jvm\", version.ref = \"kotlinPlugin\" }\nagp = \"com.android.application:8.5.0\"\n";
        let deps = dependencies(text);
        let by_package = |p: &str| deps.iter().find(|d| d.package == p).unwrap();
        let stdlib = by_package("org.jetbrains.kotlin:kotlin-stdlib");
        assert_eq!(stdlib.requirement, "2.0.21");
        assert_eq!(slice(text, stdlib.from, stdlib.to), "2.0.21");
        let jackson = by_package("com.fasterxml.jackson.core:jackson-databind");
        assert_eq!(jackson.requirement, "2.18.2");
        assert_eq!(slice(text, jackson.from, jackson.to), "2.18.2");
        let guava = by_package("com.google.guava:guava");
        assert_eq!(guava.requirement, "33.3.1-jre");
        assert_eq!(slice(text, guava.from, guava.to), "33.3.1-jre");
        let plugin = by_package("org.jetbrains.kotlin.jvm:org.jetbrains.kotlin.jvm.gradle.plugin");
        assert_eq!(plugin.requirement, "2.0.22");
        let agp = by_package("com.android.application:com.android.application.gradle.plugin");
        assert_eq!(agp.requirement, "8.5.0");
        assert_eq!(slice(text, agp.from, agp.to), "8.5.0");
        // The shared version reference is one editable position, not one per user.
        assert_eq!(deps.iter().filter(|d| d.package.starts_with("org.jetbrains.kotlin:kotlin-stdlib")).count(), 1);
    }

    #[test]
    fn completes_coordinates_in_library_fields() {
        let text = r#"[libraries]
lib = { group = "androidx.activity", name = "activity", version = "1.0" }
mod = { module = "com.google.guava:guava", version = "33.0" }
"#;
        let at = |needle: &str, extra: usize| text.find(needle).unwrap() + extra;
        let group = completion_target(text, at("androidx.activity", 10) as u32).unwrap();
        assert_eq!(group.kind, CompletionKind::Group);
        assert_eq!(group.typed, "androidx.a");
        assert_eq!(slice(text, group.from, group.to), "androidx.activity");
        assert_eq!(group.group, None);

        let name = completion_target(text, at("name = \"activity\"", 11) as u32).unwrap();
        assert_eq!(name.kind, CompletionKind::Name);
        assert_eq!(name.typed, "act");
        assert_eq!(name.group.as_deref(), Some("androidx.activity"));
        assert_eq!(slice(text, name.from, name.to), "activity");

        let module = completion_target(text, at("com.google.guava:guava", 17) as u32).unwrap();
        assert_eq!(module.kind, CompletionKind::Module);
        assert_eq!(module.typed, "com.google.guava:");
        assert_eq!(module.group.as_deref(), Some("com.google.guava"));
        assert_eq!(slice(text, module.from, module.to), "com.google.guava:guava");
        assert!(completion_target(text, 0).is_none());
    }

    #[test]
    fn reads_local_versions_from_maven_repo_and_gradle_cache() {
        let temp = tempfile::tempdir().unwrap();
        let maven = temp.path().join("m2");
        let gradle = temp.path().join("gradle");
        for path in [
            maven.join("org/example/lib/1.9.0/lib-1.9.0.jar"),
            maven.join("org/example/unrelated/1.0.0/unrelated-1.0.0.jar"),
            gradle.join("caches/modules-2/files-2.1/org.example/lib/2.0.0/hash/lib-2.0.0.jar"),
            gradle.join("caches/modules-2/files-2.1/org.example/unrelated/3.0.0/hash/u.jar"),
        ] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, b"").unwrap();
        }
        let versions = local_versions(Some(&maven), Some(&gradle), "org.example:lib");
        assert_eq!(versions, ["2.0.0", "1.9.0"]);
        assert!(local_versions(Some(&maven), Some(&gradle), "../evil:lib").is_empty());
        assert!(local_versions(Some(&maven), Some(&gradle), "org.example:../lib").is_empty());
    }

    #[test]
    fn parses_gradle_repositories_and_group_filters() {
        let settings = r#"
pluginManagement {
    repositories {
        google { mavenContent { includeGroupAndSubgroups("androidx") } }
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        google {
            mavenContent {
                includeGroupAndSubgroups("androidx")
                includeGroupAndSubgroups("com.android")
                includeGroupAndSubgroups("com.google")
            }
        }
        mavenLocal()
        mavenCentral()
        maven { url = uri("https://repo.example.com/maven/") }
        exclusiveContent {
            forRepository { maven { url = uri("https://jitpack.io") } }
            filter { includeGroupByRegex("com\\.github\\..*") }
        }
    }
}
"#;
        let set = repository_set(settings, "");
        assert_eq!(set.plugins.len(), 3);
        assert_eq!(set.plugins[0].kind, RepositoryKind::Google);
        assert!(set.plugins[0].matches("androidx.core"));
        assert!(!set.plugins[0].matches("org.example"));
        assert_eq!(set.plugins[2].kind, RepositoryKind::PluginPortal);
        assert_eq!(set.libraries.len(), 4);
        assert_eq!(set.libraries[0].kind, RepositoryKind::Google);
        assert!(set.libraries[0].matches("com.google.android.material"));
        assert!(!set.libraries[0].matches("org.example"));
        assert_eq!(set.libraries[1].kind, RepositoryKind::MavenLocal);
        assert_eq!(set.libraries[2].kind, RepositoryKind::MavenCentral);
        assert_eq!(set.libraries[3].kind, RepositoryKind::Maven { url: "https://repo.example.com/maven".into() });
        assert!(set.libraries[3].matches("org.example"));
        let exclusive = set.repositories_for("com.github.example", false).unwrap();
        assert_eq!(exclusive.len(), 1);
        assert_eq!(exclusive[0].kind, RepositoryKind::Maven { url: "https://jitpack.io".into() });
        let unrelated = set.repositories_for("org.example", false).unwrap();
        assert!(unrelated.iter().any(|repo| repo.kind == RepositoryKind::MavenCentral));
        assert!(!unrelated.iter().any(|repo| repo.kind == exclusive[0].kind));
    }

    #[test]
    fn gradle_exclusive_routes_preserve_scope_and_groovy_literals() {
        let settings = r#"
pluginManagement {
    repositories {
        gradlePluginPortal()
        exclusiveContent {
            forRepository { maven { url = "https://plugins.invalid/maven" } }
            filter { includeGroup 'com.synthetic.plugin' }
        }
    }
}
dependencyResolutionManagement {
    repositories {
        mavenCentral()
        exclusiveContent {
            // Static Groovy and Kotlin DSL filters.
            forRepository { maven { url = uri("https://packages.invalid/maven/") } }
            filter {
                includeGroupAndSubgroups("com.synthetic.private")
                includeGroup "com.synthetic.other"
            }
        }
    }
}
"#;
        let set = repository_set(settings, "");
        let private = RepositoryKind::Maven { url: "https://packages.invalid/maven".into() };
        let plugin = RepositoryKind::Maven { url: "https://plugins.invalid/maven".into() };
        for group in ["com.synthetic.private", "com.synthetic.private.nested", "com.synthetic.other"] {
            let routes = set.repositories_for(group, false).unwrap();
            assert_eq!(routes.len(), 1);
            assert_eq!(routes[0].kind, private);
        }
        assert_eq!(
            set.repositories_for("com.synthetic.privatewrong", false).unwrap()[0].kind,
            RepositoryKind::MavenCentral
        );
        assert_eq!(set.repositories_for("com.synthetic.plugin", false).unwrap()[0].kind, RepositoryKind::MavenCentral);
        assert_eq!(set.repositories_for("com.synthetic.plugin", true).unwrap()[0].kind, plugin);
        assert_eq!(set.repositories_for("com.synthetic.private", true).unwrap()[0].kind, RepositoryKind::PluginPortal);
    }

    #[test]
    fn gradle_unresolved_exclusive_routes_never_fall_back() {
        for repository in [
            "forRepository { maven { url = uri(privateUrl) } }",
            "forRepositories(privateRepository)",
            "forRepository { maven { url = uri(\"https://$host/maven\") } }",
        ] {
            let build = format!(
                r#"repositories {{
                mavenCentral()
                exclusiveContent {{ {repository} filter {{ includeGroup("com.synthetic.private") }} }}
            }}"#
            );
            let set = repository_set("", &build);
            assert!(set.repositories_for("com.synthetic.private", false).unwrap().is_empty());
            assert_eq!(
                set.repositories_for("com.synthetic.public", false).unwrap()[0].kind,
                RepositoryKind::MavenCentral
            );
        }
        for selector in [
            "includeModule(\"com.synthetic.private\", \"fixture\")",
            "includeGroup(groupVariable)",
            "includeGroup(\"com.synthetic.private\" + suffix)",
            "includeGroupByRegex(\"(?=private).+\")",
            "includeGroup(\"com.synthetic.private\"); includeModule(\"other\", \"module\")",
        ] {
            let build = format!(
                r#"repositories {{
                mavenCentral()
                exclusiveContent {{ forRepository {{ mavenCentral() }} filter {{ {selector} }} }}
            }}"#
            );
            let set = repository_set("", &build);
            assert!(set.repositories_for("com.synthetic.private", false).unwrap().is_empty(), "{selector}");
            assert!(set.repositories_for("com.synthetic.public", false).unwrap().is_empty(), "{selector}");
            assert!(set.repositories_for("com.synthetic.plugin", true).is_none());
        }
        let set = repository_set(
            "",
            r#"repositories {
            mavenCentral()
            if (custom) { exclusiveContent { forRepository { mavenCentral() } filter { includeGroup("private") } } }
        }"#,
        );
        assert!(set.repositories_for("private", false).unwrap().is_empty());
    }

    #[test]
    fn gradle_exclusive_only_scope_and_overlapping_routes_do_not_use_defaults() {
        let only = repository_set(
            "",
            r#"repositories {
            exclusiveContent { forRepository { mavenCentral() } filter { includeGroup("one") } }
        }"#,
        );
        assert_eq!(only.repositories_for("one", false).unwrap()[0].kind, RepositoryKind::MavenCentral);
        assert!(only.repositories_for("two", false).unwrap().is_empty());
        let overlap = repository_set(
            "",
            r#"repositories {
            google()
            exclusiveContent { forRepository { mavenCentral() } filter { includeGroup("one") } }
            exclusiveContent { forRepository { google() } filter { includeGroup("one") } }
        }"#,
        );
        assert!(overlap.repositories_for("one", false).unwrap().is_empty());
        assert_eq!(overlap.repositories_for("two", false).unwrap()[0].kind, RepositoryKind::Google);
    }

    #[test]
    fn gradle_unresolved_declared_scope_never_invents_default_repositories() {
        let set = repository_set("", r#"repositories { maven { url = uri(privateUrl) } }"#);
        assert!(set.repositories_for("com.synthetic.private", false).unwrap().is_empty());
        assert!(!set.catalog_public_group_allowed("com.synthetic.private", &RepositoryKind::MavenCentral));
        assert!(!set.catalog_public_prefix_allowed("com.synthetic.priv", &RepositoryKind::MavenCentral));
        assert!(set.repositories_for("plugin", true).is_none());
        let set = repository_set("", r#"repositories { }"#);
        assert!(set.repositories_for("any.group", false).unwrap().is_empty());
        let set = repository_set("", "");
        assert!(set.repositories_for("any.group", false).is_none());
        assert!(set.catalog_public_prefix_allowed("any", &RepositoryKind::MavenCentral));
    }

    #[test]
    fn gradle_detected_exclusive_dsl_with_unknown_scope_is_not_public() {
        let set = repository_set(
            "",
            r#"repositories.exclusiveContent {
            forRepository { maven { url = uri(privateUrl) } }
            filter { includeGroup("com.synthetic.private") }
        }"#,
        );
        assert!(set.repositories_for("com.synthetic.private", false).unwrap().is_empty());
        assert!(set.repositories_for("com.synthetic.private", true).unwrap().is_empty());
        assert!(!set.catalog_public_prefix_allowed("com.synthetic.priv", &RepositoryKind::MavenCentral));
        // A comment/string is not a declaration.
        let set = repository_set("", "// exclusiveContent keyword in docs\nval note = \"exclusiveContent\"");
        assert!(set.repositories_for("com.synthetic.public", false).is_none());
    }

    #[test]
    fn skips_ranges_and_invalid_documents() {
        let text = "[versions]\nbad = { strictly = \"[1.0, 2.0[\" }\n[libraries]\nranged = { module = \"g:a\", version.ref = \"bad\" }\nmissing = { module = \"g:missing\", version.ref = \"nope\" }\n";
        assert!(dependencies(text).is_empty());
        assert!(dependencies("not = [valid").is_empty());
    }

    #[test]
    fn updates_to_the_newest_release_and_filters_previews() {
        let versions = vec!["2.0.0-beta-1".into(), "1.9.1".into(), "1.10.0".into(), "1.9.0".into()];
        let upgraded = update("1.9.0", &versions).unwrap();
        assert_eq!(upgraded.latest, "1.10.0");
        assert_eq!(upgraded.replacement, "1.10.0");
        let preview = vec!["2.0.0-rc-1".into(), "2.0.0-beta-1".into(), "1.1.0-alpha01".into()];
        assert_eq!(update("2.0.0-alpha-1", &preview).unwrap().latest, "2.0.0-rc-1");
        assert!(update("2.0.0", &preview).is_none());
        assert!(update("1.0.0", &["1.1.0-alpha01".into()]).is_none());
        assert!(update("1.0.0", &["1.0.1-M1".into()]).is_none());
        assert!(update("2.18.0", &["20030203.000550".into()]).is_none());
        let guava = vec!["33.4.0-jre".into(), "33.4.0-android".into()];
        assert_eq!(update("33.3.1-jre", &guava).unwrap().latest, "33.4.0-jre");
        assert!(update("[1.0, 2.0[", &["3.0".into()]).is_none());
    }

    #[test]
    fn keeps_versions_in_the_same_compatibility_channel() {
        let versions: Vec<String> =
            ["0.9.0", "0.8.0", "0.8.0-0.6.x-compat", "0.7.1-0.6.x-compat", "0.9.0-0.6.x-compat"]
                .map(String::from)
                .to_vec();
        assert_eq!(compatible_versions("0.7.1", &versions), ["0.9.0", "0.8.0"]);
        assert_eq!(compatible_versions("", &versions), ["0.9.0", "0.8.0"]);
        assert_eq!(
            compatible_versions("0.7.1-0.6.x-compat", &versions),
            ["0.8.0-0.6.x-compat", "0.7.1-0.6.x-compat", "0.9.0-0.6.x-compat"]
        );
        assert_eq!(update("0.8.0", &versions).unwrap().latest, "0.9.0");
        let no_normal_newer = vec!["0.8.0".into(), "0.8.0-0.6.x-compat".into(), "0.7.1-0.6.x-compat".into()];
        assert!(update("0.8.0", &no_normal_newer).is_none());
        assert_eq!(update("0.7.1-0.6.x-compat", &versions).unwrap().latest, "0.9.0-0.6.x-compat");
        let only_normal = vec!["0.9.0".into(), "0.7.1-0.6.x-compat".into()];
        assert!(update("0.7.1-0.6.x-compat", &only_normal).is_none());
    }
}
