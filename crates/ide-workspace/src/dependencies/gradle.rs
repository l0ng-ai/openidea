//! Gradle version catalogs (gradle/libs.versions.toml and other *.versions.toml):
//! the version positions the editor can complete and update, including shared
//! version references, shorthand coordinates and plugin marker coordinates.
use super::maven::compare_versions;
use super::{DependencyUpdate, ManifestDependency};
use std::cmp::Ordering;
use toml_edit::{Document, Item, TableLike};

const PLUGIN_MARKER_SUFFIX: &str = ".gradle.plugin";

/// The version positions of the catalog's libraries and plugins. A shared
/// version reference is reported once, at its [versions] value.
pub fn dependencies(text: &str) -> Vec<ManifestDependency> {
    let Ok(doc) = text.parse::<Document<String>>() else { return Vec::new() };
    let versions = doc.get("versions").and_then(Item::as_table_like);
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push = |package: String, requirement: String, from: u32, to: u32| {
        if seen.insert((from, to)) {
            out.push(ManifestDependency { package, requirement, from, to });
        }
    };
    if let Some(libraries) = doc.get("libraries").and_then(Item::as_table_like) {
        for (_, item) in libraries.iter() {
            if let Some((package, requirement, from, to)) = library(text, versions, item) {
                push(package, requirement, from, to);
            }
        }
    }
    if let Some(plugins) = doc.get("plugins").and_then(Item::as_table_like) {
        for (_, item) in plugins.iter() {
            if let Some((id, requirement, from, to)) = plugin(text, versions, item) {
                push(format!("{id}:{id}{PLUGIN_MARKER_SUFFIX}"), requirement, from, to);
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
            let Some((start, end)) = string_content_range(text, value_item) else { continue };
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

fn string_content_range(text: &str, item: &Item) -> Option<(usize, usize)> {
    item.as_str()?;
    let span = item.span()?;
    let raw = text.get(span.clone())?;
    let delimiter = if raw.starts_with("\"\"\"") || raw.starts_with("'''") { 3 } else { 1 };
    if raw.len() < delimiter * 2 {
        return None;
    }
    Some((span.start + delimiter, span.end - delimiter))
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

fn library(text: &str, versions: Option<&dyn TableLike>, item: &Item) -> Option<(String, String, u32, u32)> {
    if let Some(raw) = item.as_str() {
        return shorthand(text, item, raw, true);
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
    let (requirement, from, to) = resolve_version(text, versions, table.get("version")?)?;
    Some((package, requirement, from, to))
}

fn plugin(text: &str, versions: Option<&dyn TableLike>, item: &Item) -> Option<(String, String, u32, u32)> {
    if let Some(raw) = item.as_str() {
        return shorthand(text, item, raw, false);
    }
    let table = item.as_table_like()?;
    let id = table.get("id").and_then(Item::as_str)?;
    let (requirement, from, to) = resolve_version(text, versions, table.get("version")?)?;
    Some((id.to_owned(), requirement, from, to))
}

/// A shorthand coordinate "group:name:version" (library) or "id:version" (plugin).
fn shorthand(text: &str, item: &Item, raw: &str, library: bool) -> Option<(String, String, u32, u32)> {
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
    let span = item.span()?;
    let raw_item = text.get(span.clone())?;
    let delimiter = if raw_item.starts_with("\"\"\"") || raw_item.starts_with("'''") { 3 } else { 1 };
    let content_start = span.start + delimiter;
    let content_end = span.end.checked_sub(delimiter)?;
    let content = text.get(content_start..content_end)?;
    if !content.ends_with(version) {
        return None;
    }
    let start = content_end - version.len();
    Some((prefix.to_owned(), version.to_owned(), utf16(text, start), utf16(text, content_end)))
}

fn resolve_version(text: &str, versions: Option<&dyn TableLike>, item: &Item) -> Option<(String, u32, u32)> {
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
fn scalar_or_rich(text: &str, item: &Item) -> Option<(String, u32, u32)> {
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
        let (_, from, to) = scalar_site(text, value_item)?;
        return Some((value.to_owned(), from, to));
    }
    None
}

/// A string value and the UTF-16 offsets of its contents, excluding quotes.
fn scalar_site(text: &str, item: &Item) -> Option<(String, u32, u32)> {
    let value = item.as_str()?;
    let span = item.span()?;
    let raw = text.get(span.clone())?;
    let delimiter = if raw.starts_with("\"\"\"") || raw.starts_with("'''") { 3 } else { 1 };
    if raw.len() < delimiter * 2 {
        return None;
    }
    let start = span.start + delimiter;
    let end = span.end - delimiter;
    Some((value.to_owned(), utf16(text, start), utf16(text, end)))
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
        .filter(|v| match guava_suffix {
            Some(suffix) => v.ends_with(suffix),
            None => !v.ends_with("-jre") && !v.ends_with("-android"),
        })
        .filter(|v| compare_versions(v.as_str(), current) == Ordering::Greater)
        .max_by(|a, b| compare_versions(a.as_str(), b.as_str()))?;
    Some(DependencyUpdate { latest: latest.to_owned(), replacement: latest.to_owned() })
}

fn is_preview(version: &str) -> bool {
    version.split(|c: char| !c.is_ascii_alphanumeric()).filter(|t| !t.is_empty()).any(|t| {
        let token = t.to_ascii_lowercase();
        let qualifier = token.trim_end_matches(|c: char| c.is_ascii_digit());
        matches!(
            qualifier,
            "alpha" | "beta" | "rc" | "cr" | "milestone" | "preview" | "eap" | "snapshot" | "dev" | "canary"
        )
    })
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
