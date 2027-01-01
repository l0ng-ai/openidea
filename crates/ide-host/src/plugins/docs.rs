//! Plugin documentation: Overview (`description` / `description-file`) and
//! What's New (`change-notes` / `change-notes-file`), with per-locale
//! translations from `locales/<tag>.json` and sibling `<stem>.<tag>.<ext>` files.

use ide_extension::{LOCALES_DIR, Manifest, Package, check_relative};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Maximum size of a single Markdown documentation file referenced by a manifest.
pub const MAX_PLUGIN_DOC: usize = 256 << 10;

/// Resolved Overview and What's New texts of a plugin package, plus the package
/// files they reference.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PluginDocs {
    pub description: String,
    pub change_notes: Option<String>,
    pub description_locales: BTreeMap<String, String>,
    pub change_notes_locales: BTreeMap<String, String>,
    /// Package-relative Markdown files referenced (base + localized siblings).
    pub files: Vec<PathBuf>,
}

impl PluginDocs {
    pub fn from_manifest(manifest: &Manifest) -> Self {
        Self {
            description: manifest.description.clone(),
            change_notes: manifest.change_notes.clone(),
            description_locales: BTreeMap::new(),
            change_notes_locales: BTreeMap::new(),
            files: Vec::new(),
        }
    }
}

pub(super) fn locale_tag_ok(tag: &str) -> bool {
    let mut parts = tag.split('-');
    let language = parts.next().unwrap_or_default();
    (2..=3).contains(&language.len())
        && language.chars().all(|c| c.is_ascii_alphabetic())
        && parts.all(|p| (1..=8).contains(&p.len()) && p.chars().all(|c| c.is_ascii_alphanumeric()))
}

fn is_markdown_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
}

fn read_markdown_file(pkg: &Package, path: &Path, what: &str) -> Result<String, String> {
    check_relative(path, what)?;
    if !is_markdown_path(path) {
        return Err(format!("{what} {:?}: must be a .md or .markdown file", path.display()));
    }
    let text = pkg.read_text(path)?;
    if text.len() > MAX_PLUGIN_DOC {
        return Err(format!("{}: larger than {} KiB", path.display(), MAX_PLUGIN_DOC >> 10));
    }
    Ok(text)
}

/// Discovers sibling `<stem>.<tag>.<ext>` Markdown files next to `base` (e.g.
/// `description.zh-CN.md` next to `description.md`), validates each one, and
/// returns `(tag -> text, relative_files)`.
fn discover_localized_markdown(
    pkg: &Package,
    base: &Path,
    what: &str,
) -> Result<(BTreeMap<String, String>, Vec<PathBuf>), String> {
    let Some(stem) = base.file_stem().and_then(|s| s.to_str()) else {
        return Ok((BTreeMap::new(), Vec::new()));
    };
    let Some(ext) = base.extension().and_then(|e| e.to_str()) else {
        return Ok((BTreeMap::new(), Vec::new()));
    };
    let parent_rel = base.parent().unwrap_or_else(|| Path::new(""));
    let parent_dir = pkg.dir.join(parent_rel);
    let Ok(entries) = std::fs::read_dir(&parent_dir) else {
        return Ok((BTreeMap::new(), Vec::new()));
    };
    let mut names: Vec<String> = entries.filter_map(|e| e.ok()?.file_name().into_string().ok()).collect();
    names.sort();

    let prefix = format!("{stem}.");
    let suffix_len = ext.len() + 1; // ".<ext>"
    let mut localized = BTreeMap::new();
    let mut files = Vec::new();
    for name in names {
        if name.len() <= prefix.len() + suffix_len || !name.starts_with(&prefix) {
            continue;
        }
        let Some((before_ext, file_ext)) = name.rsplit_once('.') else {
            continue;
        };
        if !file_ext.eq_ignore_ascii_case(ext) {
            continue;
        }
        let Some(tag) = before_ext.strip_prefix(&prefix) else {
            continue;
        };
        if !locale_tag_ok(tag) {
            continue;
        }
        let rel = if parent_rel.as_os_str().is_empty() { PathBuf::from(&name) } else { parent_rel.join(&name) };
        let text = read_markdown_file(pkg, &rel, what)?;
        localized.insert(tag.to_owned(), text);
        files.push(rel);
    }
    Ok((localized, files))
}

/// Reads valid `locales/<tag>.json` catalogs from `pkg` (malformed catalogs are
/// ignored here and reported by `ui_points::locales` during `prepare`).
pub(super) fn read_locale_catalogs(pkg: &Package) -> BTreeMap<String, BTreeMap<String, String>> {
    let dir = Path::new(LOCALES_DIR);
    let Ok(entries) = std::fs::read_dir(pkg.dir.join(dir)) else {
        return BTreeMap::new();
    };
    let mut out = BTreeMap::new();
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else { continue };
        let Some(tag) = name.strip_suffix(".json") else { continue };
        if !locale_tag_ok(tag) {
            continue;
        }
        let Ok(text) = pkg.read_text(&dir.join(&name)) else { continue };
        let Ok(raw) = serde_json::from_str::<BTreeMap<String, Value>>(&text) else { continue };
        let catalog: BTreeMap<String, String> =
            raw.into_iter().filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_owned()))).collect();
        out.insert(tag.to_owned(), catalog);
    }
    out
}

pub(super) fn lookup_translation<'a>(catalog: &'a BTreeMap<String, String>, source: &str) -> Option<&'a str> {
    if let Some(v) = catalog.get(source) {
        return Some(v.as_str());
    }
    let trimmed = source.trim();
    if trimmed != source {
        return catalog.get(trimmed).map(String::as_str);
    }
    None
}

/// Adds the plugin's own explanations (`[capabilities.reasons]`) to `capabilities`, with their
/// translations from the package's `locales/<tag>.json`.
pub fn explain_capabilities(capabilities: &mut [ide_extension::CapabilityInfo], pkg: &Package) {
    let reasons = &pkg.manifest.capabilities.reasons;
    if reasons.is_empty() {
        return;
    }
    let catalogs = read_locale_catalogs(pkg);
    for cap in capabilities.iter_mut() {
        let Some(reason) = reasons.get(&cap.id) else { continue };
        cap.reason_locales = catalogs
            .iter()
            .filter_map(|(tag, catalog)| Some((tag.clone(), lookup_translation(catalog, reason)?.to_owned())))
            .collect();
        cap.reason = Some(reason.clone());
    }
}

/// Reads and validates a plugin package's Overview (`description` / `description-file`)
/// and What's New (`change-notes` / `change-notes-file`), along with their
/// per-locale translations from `locales/<tag>.json` and localized Markdown siblings.
pub fn plugin_docs(pkg: &Package) -> Result<PluginDocs, String> {
    let mut files = Vec::new();
    let description = match &pkg.manifest.description_file {
        Some(path) => {
            let text = read_markdown_file(pkg, path, "description-file")?;
            files.push(path.clone());
            text
        }
        None => pkg.manifest.description.clone(),
    };
    let change_notes = match &pkg.manifest.change_notes_file {
        Some(path) => {
            let text = read_markdown_file(pkg, path, "change-notes-file")?;
            files.push(path.clone());
            Some(text).filter(|s| !s.trim().is_empty())
        }
        None => pkg.manifest.change_notes.clone(),
    };

    let mut description_locales = BTreeMap::new();
    let mut change_notes_locales = BTreeMap::new();

    for (tag, catalog) in read_locale_catalogs(pkg) {
        if !description.trim().is_empty()
            && let Some(tr) = lookup_translation(&catalog, &description)
        {
            description_locales.insert(tag.clone(), tr.to_owned());
        }
        if let Some(notes) = &change_notes
            && !notes.trim().is_empty()
            && let Some(tr) = lookup_translation(&catalog, notes)
        {
            change_notes_locales.insert(tag.clone(), tr.to_owned());
        }
    }

    if let Some(path) = &pkg.manifest.description_file {
        let (localized, extra_files) = discover_localized_markdown(pkg, path, "description-file")?;
        description_locales.extend(localized);
        files.extend(extra_files);
    }
    if let Some(path) = &pkg.manifest.change_notes_file {
        let (localized, extra_files) = discover_localized_markdown(pkg, path, "change-notes-file")?;
        change_notes_locales.extend(localized);
        files.extend(extra_files);
    }

    files.sort();
    files.dedup();
    Ok(PluginDocs { description, change_notes, description_locales, change_notes_locales, files })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pkg_with(dir: &Path, extra_toml: &str) -> Package {
        let src = format!(
            "id = \"acme.docs\"\nname = \"Docs\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.18\"\n{extra_toml}"
        );
        let manifest = Manifest::parse(&src).unwrap();
        Package::new(manifest, dir.to_path_buf())
    }

    #[test]
    fn inline_fields_and_locale_catalog_translations() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("locales")).unwrap();
        std::fs::write(
            tmp.path().join("locales/zh-CN.json"),
            r#"{
                "Plain description.": "纯文本描述。",
                "0.2.0 — fixes\n0.1.0 — init": "0.2.0 — 修复\n0.1.0 — 初始版本"
            }"#,
        )
        .unwrap();
        let pkg = pkg_with(
            tmp.path(),
            "description = \"Plain description.\"\nchange-notes = \"\"\"\n0.2.0 — fixes\n0.1.0 — init\n\"\"\"\n",
        );
        let docs = plugin_docs(&pkg).unwrap();
        assert_eq!(docs.description, "Plain description.");
        assert_eq!(docs.description_locales.get("zh-CN").map(String::as_str), Some("纯文本描述。"));
        assert_eq!(docs.change_notes_locales.get("zh-CN").map(String::as_str), Some("0.2.0 — 修复\n0.1.0 — 初始版本"));
        assert!(docs.files.is_empty());
    }

    #[test]
    fn capability_reasons_come_with_their_translations() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("locales")).unwrap();
        std::fs::write(tmp.path().join("locales/zh-CN.json"), r#"{ "Imports a log you copied.": "导入复制的日志。" }"#)
            .unwrap();
        let src = "id = \"acme.docs\"\nname = \"Docs\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.19\"\n\
                   [capabilities]\nrequired = [\"project.read\"]\noptional = [\"clipboard.read\"]\n\
                   [capabilities.reasons]\n\"clipboard.read\" = \"Imports a log you copied.\"\n";
        let pkg = Package::new(Manifest::parse(src).unwrap(), tmp.path().to_path_buf());
        let m = &pkg.manifest;
        let mut caps: Vec<_> = m
            .capabilities
            .all()
            .map(|c| ide_extension::CapabilityInfo::new(c, m.capabilities.is_optional(c), false))
            .collect();
        explain_capabilities(&mut caps, &pkg);
        let clipboard = caps.iter().find(|c| c.id == "clipboard.read").unwrap();
        assert_eq!(clipboard.reason.as_deref(), Some("Imports a log you copied."));
        assert_eq!(clipboard.reason_locales.get("zh-CN").map(String::as_str), Some("导入复制的日志。"));
        // The host's own description stays.
        assert_eq!(clipboard.description, ide_extension::Capability::ClipboardRead.describe());
        let read = caps.iter().find(|c| c.id == "project.read").unwrap();
        assert_eq!((read.reason.as_deref(), read.reason_locales.len()), (None, 0));
    }

    #[test]
    fn markdown_files_and_localized_siblings_are_loaded_and_tracked() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("docs")).unwrap();
        std::fs::create_dir_all(tmp.path().join("locales")).unwrap();
        std::fs::write(tmp.path().join("docs/overview.md"), "# English Overview\n\n- Item 1\n").unwrap();
        std::fs::write(tmp.path().join("docs/overview.zh-CN.md"), "# 中文概览\n\n- 条目 1\n").unwrap();
        std::fs::write(tmp.path().join("docs/overview.fr.md"), "# Aperçu\n").unwrap();
        std::fs::write(tmp.path().join("CHANGELOG.md"), "## 1.0.0\n\n- Initial\n").unwrap();
        std::fs::write(tmp.path().join("CHANGELOG.zh-CN.md"), "## 1.0.0\n\n- 首发\n").unwrap();
        // Sibling localized .md takes precedence over locales/<tag>.json for the same tag.
        std::fs::write(tmp.path().join("locales/zh-CN.json"), r##"{ "# English Overview\n\n- Item 1": "from json" }"##)
            .unwrap();

        let pkg =
            pkg_with(tmp.path(), "description-file = \"docs/overview.md\"\nchange-notes-file = \"CHANGELOG.md\"\n");
        let docs = plugin_docs(&pkg).unwrap();
        assert_eq!(docs.description, "# English Overview\n\n- Item 1\n");
        assert_eq!(docs.description_locales.get("zh-CN").map(String::as_str), Some("# 中文概览\n\n- 条目 1\n"));
        assert_eq!(docs.description_locales.get("fr").map(String::as_str), Some("# Aperçu\n"));
        assert_eq!(docs.change_notes.as_deref(), Some("## 1.0.0\n\n- Initial\n"));
        assert_eq!(docs.change_notes_locales.get("zh-CN").map(String::as_str), Some("## 1.0.0\n\n- 首发\n"));
        assert_eq!(
            docs.files,
            vec![
                PathBuf::from("CHANGELOG.md"),
                PathBuf::from("CHANGELOG.zh-CN.md"),
                PathBuf::from("docs/overview.fr.md"),
                PathBuf::from("docs/overview.md"),
                PathBuf::from("docs/overview.zh-CN.md"),
            ]
        );
    }

    #[test]
    fn rejects_missing_non_markdown_non_utf8_and_oversized_files() {
        let tmp = tempfile::tempdir().unwrap();

        // Missing file
        let missing = pkg_with(tmp.path(), "description-file = \"missing.md\"\n");
        assert!(plugin_docs(&missing).unwrap_err().contains("no such file"));

        // Non-markdown extension
        std::fs::write(tmp.path().join("notes.txt"), "hello").unwrap();
        let bad_ext = pkg_with(tmp.path(), "change-notes-file = \"notes.txt\"\n");
        assert!(plugin_docs(&bad_ext).unwrap_err().contains(".md or .markdown"));

        // Invalid UTF-8 in localized sibling
        std::fs::write(tmp.path().join("description.md"), "# OK\n").unwrap();
        std::fs::write(tmp.path().join("description.zh-CN.md"), [0xff, 0xfe, 0xfd]).unwrap();
        let bad_utf8 = pkg_with(tmp.path(), "description-file = \"description.md\"\n");
        assert!(plugin_docs(&bad_utf8).unwrap_err().contains("not UTF-8"));
        std::fs::remove_file(tmp.path().join("description.zh-CN.md")).unwrap();

        // Oversized file
        let huge = "a".repeat(MAX_PLUGIN_DOC + 1);
        std::fs::write(tmp.path().join("CHANGELOG.md"), huge).unwrap();
        let oversized = pkg_with(tmp.path(), "change-notes-file = \"CHANGELOG.md\"\n");
        assert!(plugin_docs(&oversized).unwrap_err().contains("larger than"));
    }
}
