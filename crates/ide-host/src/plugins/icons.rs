//! The `iconThemes` extension point: file and folder icons.
//!
//! ```toml
//! [[contributes.iconThemes]]
//! id = "material"
//! label = "Material Icons"
//! path = "icons/theme.json"
//! ```
//!
//! `theme.json` (paths relative to the package):
//!
//! ```json
//! {
//!   "iconDefinitions": { "rust": "icons/rust.svg", "folder-src": "icons/folder-src.svg" },
//!   "file": "file", "folder": "folder", "folderExpanded": "folder-open",
//!   "fileExtensions": { "rs": "rust" },
//!   "fileNames": { "cargo.toml": "cargo" },
//!   "folderNames": { "src": "folder-src" }
//! }
//! ```
//!
//! Every SVG is sanitised here (allow-listed elements and attributes, no
//! scripts, event handlers, external references or entities) and stored as an
//! asset; the client fetches the mapping and the icons only when the theme is
//! selected, so installed icon themes cost nothing at start-up.

use super::icon_extensions::{Choice, DARK_SUFFIX, Extensions, Group, IconDefinition, Pattern, check_icon_id};
use super::icon_settings::{self, SettingsSection};
use ide_extension::package::PluginIcon;
use ide_extension::{Package, UiDecl, check_relative, decode, validate_item_id};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

pub const POINT_ID: &str = "iconThemes";
const MAX_ICONS: usize = 5000;
pub(super) const MAX_SVG: usize = 64 << 10;
const MAX_MAPPINGS: usize = 20_000;
/// Role icons of folders a theme may also name (`roleFolderNames`): source roots, packages, modules, …
const FOLDER_ROLES: &[&str] = &[
    "folder-source",
    "folder-test",
    "folder-resources",
    "folder-test-resources",
    "folder-generated-source",
    "folder-generated-test",
    "folder-excluded",
    "folder-compiled",
    "folder-javadoc",
    "folder-library",
    "folder-github",
    "package",
    "module",
    "gradle-project",
    "gradle-module",
    "maven-project",
    "maven-module",
];
/// A plugin's own icon is inline in every plugin listing and index entry.
pub const MAX_PLUGIN_ICON: usize = 16 << 10;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decl {
    id: String,
    label: String,
    path: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ThemeFile {
    icon_definitions: BTreeMap<String, IconDefinition>,
    #[serde(default)]
    file: Option<String>,
    #[serde(default)]
    folder: Option<String>,
    #[serde(default)]
    folder_expanded: Option<String>,
    #[serde(default)]
    folder_open: Option<String>,
    #[serde(default)]
    file_extensions: BTreeMap<String, String>,
    #[serde(default)]
    file_names: BTreeMap<String, String>,
    #[serde(default)]
    folder_names: BTreeMap<String, String>,
    #[serde(default)]
    role_folder_names: Vec<String>,
    #[serde(default)]
    patterns: Vec<Pattern>,
    #[serde(default)]
    overrides: BTreeMap<String, String>,
    #[serde(default)]
    groups: Vec<Group>,
    #[serde(default)]
    choices: Vec<Choice>,
    #[serde(default)]
    accent: bool,
    #[serde(default)]
    settings: Vec<SettingsSection>,
}

/// Asset id of a theme's mapping (JSON).
pub fn map_asset(theme: &str) -> String {
    format!("iconTheme/{theme}/map")
}

pub fn settings_asset(theme: &str) -> String {
    format!("iconTheme/{theme}/settings")
}

/// Asset id prefix of a theme's SVGs (`…/svg/<icon id>`).
pub fn svg_prefix(theme: &str) -> String {
    format!("iconTheme/{theme}/svg/")
}

/// An SVG icon of the package, size-checked (`max` bytes) and sanitised.
pub(super) fn read_icon(pkg: &Package, path: &std::path::Path, max: usize) -> Result<String, String> {
    check_relative(path, "icon")?;
    let svg = pkg.read_text(path)?;
    if svg.len() > max {
        return Err(format!("{}: larger than {} KiB", path.display(), max >> 10));
    }
    sanitize_svg(&svg).map_err(|e| format!("{}: {e}", path.display()))
}

/// The manifest's `icon` / `icon-dark`, read and sanitised.
pub fn plugin_icon(pkg: &Package) -> Result<Option<PluginIcon>, String> {
    let read = |path: &std::path::Path| read_icon(pkg, path, MAX_PLUGIN_ICON);
    let Some(light) = &pkg.manifest.icon else { return Ok(None) };
    let dark = pkg.manifest.icon_dark.as_deref().map(read).transpose()?;
    Ok(Some(PluginIcon { light: read(light)?, dark }))
}

pub(super) fn icon_theme(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: Decl = decode(POINT_ID, decl)?;
    validate_item_id(&d.id, "icon theme id")?;
    if d.label.trim().is_empty() {
        return Err(format!("icon theme {:?} has an empty label", d.id));
    }
    let src = pkg.read_text(&d.path)?;
    let mut theme: ThemeFile = serde_json::from_str(&src).map_err(|e| format!("{}: {e}", d.path.display()))?;
    let extensions = Extensions {
        patterns: std::mem::take(&mut theme.patterns),
        overrides: std::mem::take(&mut theme.overrides),
        groups: std::mem::take(&mut theme.groups),
        choices: std::mem::take(&mut theme.choices),
        accent: theme.accent,
    };
    let at = |what: &str| format!("{} ({what})", d.path.display());
    if theme.icon_definitions.len() > MAX_ICONS {
        return Err(format!("{}: more than {MAX_ICONS} icons", d.path.display()));
    }
    let mappings = theme.file_extensions.len()
        + theme.file_names.len()
        + theme.folder_names.len()
        + theme.role_folder_names.len()
        + extensions.mappings();
    if mappings > MAX_MAPPINGS {
        return Err(format!("{}: more than {MAX_MAPPINGS} mappings", d.path.display()));
    }
    let defined: BTreeSet<&str> = theme.icon_definitions.keys().map(String::as_str).collect();
    let check_ref = |icon: &str, what: &str| -> Result<(), String> {
        if defined.contains(icon) { Ok(()) } else { Err(format!("{}: unknown icon {icon:?}", at(what))) }
    };
    for icon in theme.icon_definitions.keys() {
        check_icon_id(icon)?;
    }
    extensions.validate(&check_ref)?;
    icon_settings::validate(&theme.settings, &extensions).map_err(|e| format!("{}: {e}", d.path.display()))?;
    for (what, icon) in [
        ("file", &theme.file),
        ("folder", &theme.folder),
        ("folderExpanded", &theme.folder_expanded),
        ("folderOpen", &theme.folder_open),
    ] {
        if let Some(icon) = icon {
            check_ref(icon, what)?;
        }
    }
    // Extensions may be written with their dot (`.rs`); names keep theirs (`.github`, `.gitignore`).
    let lower = |map: &BTreeMap<String, String>, what: &str| -> Result<BTreeMap<String, String>, String> {
        let mut out = BTreeMap::new();
        for (k, icon) in map {
            check_ref(icon, what)?;
            let key = k.trim();
            let key = if what == "fileExtensions" { key.trim_start_matches('.') } else { key }.to_lowercase();
            if key.is_empty() || key.contains(['/', '\\']) {
                return Err(format!("{}: invalid key {k:?}", at(what)));
            }
            out.insert(key, icon.clone());
        }
        Ok(out)
    };
    let file_extensions = lower(&theme.file_extensions, "fileExtensions")?;
    let file_names = lower(&theme.file_names, "fileNames")?;
    let folder_names = lower(&theme.folder_names, "folderNames")?;
    let mut seen_roles = BTreeSet::new();
    for role in &theme.role_folder_names {
        if !FOLDER_ROLES.contains(&role.as_str()) {
            return Err(format!("{}: unknown folder role {role:?}", at("roleFolderNames")));
        }
        if !seen_roles.insert(role.as_str()) {
            return Err(format!("{}: duplicate folder role {role:?}", at("roleFolderNames")));
        }
    }

    let mut assets = Vec::with_capacity(theme.icon_definitions.len() + 1);
    let mut files = vec![d.path.clone()];
    for (icon, def) in &theme.icon_definitions {
        let dark = def.dark().map(|path| (path, DARK_SUFFIX));
        for (path, suffix) in std::iter::once((def.light(), "")).chain(dark) {
            let clean = read_icon(pkg, path, MAX_SVG)?;
            assets.push((format!("{}{icon}{suffix}", svg_prefix(&d.id)), clean));
            files.push(path.clone());
        }
    }
    let map = serde_json::json!({
        "file": theme.file,
        "folder": theme.folder,
        "folderExpanded": theme.folder_expanded,
        "folderOpen": theme.folder_open,
        "fileExtensions": file_extensions,
        "fileNames": file_names,
        "folderNames": folder_names,
        "roleFolderNames": theme.role_folder_names,
        "patterns": extensions.patterns,
        "overrides": extensions.overrides,
        "groups": extensions.groups,
        "choices": extensions.choices,
        "accent": extensions.accent,
    });
    if !theme.settings.is_empty() {
        assets.push((settings_asset(&d.id), icon_settings::summary(&theme.settings, &extensions).to_string()));
    }
    assets.push((map_asset(&d.id), map.to_string()));
    let json = serde_json::json!({ "id": d.id, "label": d.label, "icons": theme.icon_definitions.len() });
    let mut out = UiDecl::new(d.id.clone(), d.label, json);
    out.files = files;
    out.assets = assets;
    Ok(out)
}

// ---------------------------------------------------------------------------
// SVG sanitiser

const ELEMENTS: &[&str] = &[
    "svg",
    "g",
    "path",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "rect",
    "defs",
    "lineargradient",
    "radialgradient",
    "stop",
    "clippath",
    "mask",
    "use",
    "symbol",
    "pattern",
    "text",
    "tspan",
    "filter",
    "fegaussianblur",
    "feoffset",
    "feblend",
    "fecolormatrix",
    "feflood",
    "fecomposite",
    "femerge",
    "femergenode",
    "fedropshadow",
];

/// Dropped with their content: harmless metadata.
const STRIPPED: &[&str] = &["title", "desc", "metadata"];

const ATTRIBUTES: &[&str] = &[
    "id",
    "class",
    "viewbox",
    "width",
    "height",
    "x",
    "y",
    "x1",
    "y1",
    "x2",
    "y2",
    "cx",
    "cy",
    "r",
    "rx",
    "ry",
    "fx",
    "fy",
    "d",
    "points",
    "transform",
    "fill",
    "fill-opacity",
    "fill-rule",
    "clip-rule",
    "clip-path",
    "mask",
    "stroke",
    "stroke-width",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-opacity",
    "opacity",
    "offset",
    "stop-color",
    "stop-opacity",
    "gradientunits",
    "gradienttransform",
    "spreadmethod",
    "patternunits",
    "patterncontentunits",
    "patterntransform",
    "clippathunits",
    "maskunits",
    "maskcontentunits",
    "preserveaspectratio",
    "style",
    "href",
    "xlink:href",
    "xmlns",
    "xmlns:xlink",
    "version",
    "font-family",
    "font-size",
    "font-weight",
    "text-anchor",
    "dominant-baseline",
    "letter-spacing",
    "display",
    "visibility",
    "color",
    "filter",
    "in",
    "in2",
    "result",
    "stddeviation",
    "dx",
    "dy",
    "mode",
    "operator",
    "values",
    "type",
    "flood-color",
    "flood-opacity",
    "k1",
    "k2",
    "k3",
    "k4",
    "filterunits",
    "primitiveunits",
    "vector-effect",
    "shape-rendering",
    "isolation",
    "mix-blend-mode",
];

/// Parses `src` and re-serialises the allow-listed subset. Fails on anything
/// that could execute, fetch or escape (scripts, `foreignObject`, event
/// handlers, external `href`s, `url()` to anything but a local fragment,
/// DTDs, entities, CDATA).
pub fn sanitize_svg(src: &str) -> Result<String, String> {
    let mut out = String::with_capacity(src.len());
    // The open elements, spelled as in `src`: a closing tag has to repeat that.
    let mut stack: Vec<&str> = Vec::new();
    // Depth inside a stripped element (its content is skipped).
    let mut skip_depth = 0usize;
    let mut seen_root = false;
    let mut rest = src;
    while !rest.is_empty() {
        let Some(lt) = rest.find('<') else {
            if skip_depth == 0 && !stack.is_empty() {
                out.push_str(&text(rest)?);
            } else if !rest.trim().is_empty() && stack.is_empty() {
                return Err("text outside the <svg> element".into());
            }
            break;
        };
        if lt > 0 {
            let t = &rest[..lt];
            if skip_depth == 0 && !stack.is_empty() {
                out.push_str(&text(t)?);
            } else if stack.is_empty() && !t.trim().is_empty() {
                return Err("text outside the <svg> element".into());
            }
        }
        rest = &rest[lt..];
        if let Some(after) = rest.strip_prefix("<!--") {
            let end = after.find("-->").ok_or("unterminated comment")?;
            rest = &after[end + 3..];
            continue;
        }
        if rest.starts_with("<?") {
            let end = rest.find("?>").ok_or("unterminated processing instruction")?;
            rest = &rest[end + 2..];
            continue;
        }
        if rest.starts_with("<!") {
            return Err("DTDs, entities and CDATA are not allowed".into());
        }
        if let Some(after) = rest.strip_prefix("</") {
            let end = after.find('>').ok_or("unterminated closing tag")?;
            let name = after[..end].trim();
            rest = &after[end + 1..];
            let open = stack.pop().ok_or_else(|| format!("unexpected </{name}>"))?;
            if !open.eq_ignore_ascii_case(name) {
                return Err(format!("</{name}> does not close <{open}>"));
            }
            if skip_depth > 0 {
                skip_depth -= 1;
            } else {
                out.push_str(&format!("</{open}>"));
            }
            continue;
        }
        // Start tag.
        let end = tag_end(rest).ok_or("unterminated tag")?;
        let inner = &rest[1..end];
        rest = &rest[end + 1..];
        let self_closing = inner.trim_end().ends_with('/');
        let inner = inner.trim_end().trim_end_matches('/');
        let name_end = inner.find(|c: char| c.is_whitespace()).unwrap_or(inner.len());
        let raw_name = &inner[..name_end];
        let name = raw_name.to_ascii_lowercase();
        if name.is_empty() {
            return Err("empty tag".into());
        }
        if stack.is_empty() {
            if seen_root || name != "svg" {
                return Err("the file must contain exactly one <svg> element".into());
            }
            seen_root = true;
        }
        if !self_closing {
            stack.push(raw_name);
        }
        if skip_depth > 0 {
            if !self_closing {
                skip_depth += 1;
            }
            continue;
        }
        if STRIPPED.contains(&name.as_str()) || name.contains(':') {
            // Editor metadata (sodipodi:namedview) or descriptive text.
            if !self_closing {
                skip_depth = 1;
            }
            continue;
        }
        if !ELEMENTS.contains(&name.as_str()) {
            return Err(format!("<{raw_name}> is not allowed"));
        }
        out.push('<');
        out.push_str(raw_name);
        for (attr, value) in attributes(&inner[name_end..])? {
            let key = attr.to_ascii_lowercase();
            if key.starts_with("on") {
                return Err(format!("event handler {attr} is not allowed"));
            }
            if key.contains(':') && !matches!(key.as_str(), "xlink:href" | "xmlns:xlink") {
                continue; // inkscape:label, sodipodi:docname, …
            }
            if !ATTRIBUTES.contains(&key.as_str()) && !key.starts_with("data-") && !key.starts_with("aria-") {
                return Err(format!("attribute {attr} is not allowed"));
            }
            check_value(&key, &value).map_err(|e| format!("{attr}: {e}"))?;
            out.push(' ');
            out.push_str(&attr);
            out.push_str("=\"");
            out.push_str(&escape(&value));
            out.push('"');
        }
        out.push_str(if self_closing { "/>" } else { ">" });
    }
    if !stack.is_empty() {
        return Err(format!("<{}> is not closed", stack.last().unwrap_or(&"?")));
    }
    if !seen_root {
        return Err("no <svg> element".into());
    }
    Ok(out)
}

/// Index of the `>` ending the tag at the start of `s`, skipping quoted values.
fn tag_end(s: &str) -> Option<usize> {
    let mut quote: Option<char> = None;
    for (i, c) in s.char_indices().skip(1) {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), _) => {}
            (None, '"' | '\'') => quote = Some(c),
            (None, '>') => return Some(i),
            (None, '<') => return None,
            _ => {}
        }
    }
    None
}

fn attributes(s: &str) -> Result<Vec<(String, String)>, String> {
    let mut out = Vec::new();
    let mut rest = s.trim_start();
    while !rest.is_empty() {
        let eq = rest.find('=').ok_or_else(|| format!("attribute without value near {:?}", clip(rest)))?;
        let name = rest[..eq].trim();
        if name.is_empty() || name.contains(|c: char| c.is_whitespace() || c == '"' || c == '\'') {
            return Err(format!("malformed attribute near {:?}", clip(rest)));
        }
        let after = rest[eq + 1..].trim_start();
        let quote = after.chars().next().filter(|c| *c == '"' || *c == '\'').ok_or("unquoted attribute value")?;
        let close = after[1..].find(quote).ok_or("unterminated attribute value")?;
        let value = decode_entities(&after[1..1 + close])?;
        if out.iter().any(|(n, _): &(String, String)| n.eq_ignore_ascii_case(name)) {
            return Err(format!("duplicate attribute {name}"));
        }
        out.push((name.to_owned(), value));
        rest = after[close + 2..].trim_start();
    }
    Ok(out)
}

fn check_value(key: &str, value: &str) -> Result<(), String> {
    let lower = value.to_ascii_lowercase();
    if matches!(key, "href" | "xlink:href") {
        return if value.starts_with('#') { Ok(()) } else { Err("only local references (#id) are allowed".into()) };
    }
    if key == "xmlns" || key == "xmlns:xlink" {
        return Ok(());
    }
    if lower.contains("javascript:")
        || lower.contains("expression(")
        || lower.contains("@import")
        // These CSS image/URL functions accept bare strings, bypassing url().
        || ["image(", "image-set(", "src("].iter().any(|function| lower.contains(function))
        || value.contains('\\')
    {
        return Err("unsafe value".into());
    }
    let mut rest = lower.as_str();
    while let Some(i) = rest.find("url(") {
        let inner = rest[i + 4..].trim_start().trim_start_matches(['"', '\'']);
        if !inner.starts_with('#') {
            return Err("url() may only reference a local fragment".into());
        }
        rest = &rest[i + 4..];
    }
    Ok(())
}

fn decode_entities(s: &str) -> Result<String, String> {
    if !s.contains('&') {
        return Ok(s.to_owned());
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let semi = rest[i..].find(';').ok_or("unterminated entity")?;
        let ent = &rest[i + 1..i + semi];
        let c = match ent {
            "amp" => '&',
            "lt" => '<',
            "gt" => '>',
            "quot" => '"',
            "apos" => '\'',
            _ => {
                let code = if let Some(hex) = ent.strip_prefix("#x").or_else(|| ent.strip_prefix("#X")) {
                    u32::from_str_radix(hex, 16).ok()
                } else if let Some(dec) = ent.strip_prefix('#') {
                    dec.parse().ok()
                } else {
                    None
                };
                code.and_then(char::from_u32).ok_or_else(|| format!("entity &{ent}; is not allowed"))?
            }
        };
        out.push(c);
        rest = &rest[i + semi + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

fn text(t: &str) -> Result<String, String> {
    Ok(escape(&decode_entities(t)?))
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn clip(s: &str) -> &str {
    let mut end = s.len().min(24);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// XML names are case-sensitive: `</lineargradient>` does not close `<linearGradient>`, and
    /// a browser draws nothing of an image that isn't well-formed.
    #[test]
    fn a_closing_tag_is_spelled_like_its_opening_one() {
        let svg = r#"<svg><defs><linearGradient id="a"><stop offset="0"/></linearGradient></defs></svg>"#;
        assert_eq!(sanitize_svg(svg).unwrap(), svg);
        // One that differs only in case was accepted so far, and comes out right.
        assert_eq!(sanitize_svg("<svg><clipPath></clippath></SVG>").unwrap(), "<svg><clipPath></clipPath></svg>");
        assert!(sanitize_svg("<svg><g></clipPath></svg>").is_err());
    }

    #[test]
    fn keeps_ordinary_icons() {
        let src = r##"<?xml version="1.0"?>
<!-- Material icon -->
<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="x" viewBox="0 0 24 24" inkscape:version="1">
  <title>rust</title>
  <defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs>
  <path fill="url(#g)" d="M1 2h3 &amp; 4" style="opacity:.5"/>
  <use href="#g"/>
</svg>"##;
        let out = sanitize_svg(src).unwrap();
        assert!(out.starts_with("<svg xmlns="), "{out}");
        assert!(!out.contains("title") && !out.contains("inkscape") && !out.contains("<!--"));
        assert!(out.contains(r#"fill="url(#g)""#));
        assert!(out.contains(r#"d="M1 2h3 &amp; 4""#));
        assert!(out.ends_with("</svg>"));
    }

    #[test]
    fn rejects_active_content() {
        let bad = [
            r##"<svg><script>alert(1)</script></svg>"##,
            r##"<svg onload="alert(1)"></svg>"##,
            r##"<svg><foreignObject/></svg>"##,
            r##"<svg><use href="https://evil/x.svg#a"/></svg>"##,
            r##"<svg><use xlink:href="data:image/svg+xml,..."/></svg>"##,
            r##"<svg><rect style="fill:url(https://evil)"/></svg>"##,
            r##"<svg><rect fill="url( 'http://x' )"/></svg>"##,
            r##"<svg><rect style="background-image:image-set('https://evil/x.png' 1x)"/></svg>"##,
            r##"<svg><rect style="background-image:-webkit-image-set('https://evil/x.png' 1x)"/></svg>"##,
            r##"<svg><rect style="background-image:image('https://evil/x.png')"/></svg>"##,
            r##"<svg><rect style="fill:src('https://evil/x.svg')"/></svg>"##,
            r##"<!DOCTYPE svg [<!ENTITY x "y">]><svg/>"##,
            r##"<svg><![CDATA[x]]></svg>"##,
            r##"<svg><a href="#x"/></svg>"##,
            r##"<svg><rect width="&xx;"/></svg>"##,
            r##"<svg><rect width=10/></svg>"##,
            r##"<svg><g></svg>"##,
            r##"<svg/><svg/>"##,
            r##"<g/>"##,
            r##"hello"##,
            r##"<svg><rect style="behavior:url(#x);x:expression(1)"/></svg>"##,
        ];
        for src in bad {
            assert!(sanitize_svg(src).is_err(), "accepted: {src}");
        }
    }

    #[test]
    fn theme_files_validate_and_produce_assets() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::create_dir_all(dir.join("icons")).unwrap();
        std::fs::write(dir.join("icons/rust.svg"), r#"<svg viewBox="0 0 16 16"><path d="M0 0h16v16z"/></svg>"#)
            .unwrap();
        std::fs::write(dir.join("icons/file.svg"), r#"<svg viewBox="0 0 16 16"><rect width="16" height="16"/></svg>"#)
            .unwrap();
        std::fs::write(
            dir.join("theme.json"),
            r#"{"iconDefinitions":{"rust":"icons/rust.svg","file":"icons/file.svg"},"file":"file",
                "fileExtensions":{".RS":"rust"},"fileNames":{"Cargo.toml":"rust",".gitignore":"file"},
                "folderNames":{".GitHub":"file","src":"rust"}}"#,
        )
        .unwrap();
        let manifest = ide_extension::Manifest::parse(
            "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"",
        )
        .unwrap();
        let pkg = Package::new(manifest, dir.to_path_buf());
        let decl = |path: &str| {
            let mut t = toml::Table::new();
            t.insert("id".into(), "m".into());
            t.insert("label".into(), "M".into());
            t.insert("path".into(), path.into());
            toml::Value::Table(t)
        };
        let d = icon_theme(&pkg, decl("theme.json")).unwrap();
        assert_eq!(d.json["icons"], 2);
        assert_eq!(d.files.len(), 3);
        let map: serde_json::Value =
            serde_json::from_str(&d.assets.iter().find(|(k, _)| *k == map_asset("m")).unwrap().1).unwrap();
        assert_eq!(map["fileExtensions"]["rs"], "rust");
        assert_eq!(map["fileNames"]["cargo.toml"], "rust");
        // Names keep their leading dot (only extensions drop it).
        assert_eq!(map["fileNames"][".gitignore"], "file");
        assert_eq!(map["folderNames"][".github"], "file");
        assert_eq!(map["folderNames"]["src"], "rust");
        assert!(map["folderNames"].get("github").is_none());
        assert!(d.assets.iter().any(|(k, _)| *k == format!("{}rust", svg_prefix("m"))));

        std::fs::write(dir.join("bad.json"), r#"{"iconDefinitions":{},"fileExtensions":{"rs":"nope"}}"#).unwrap();
        assert!(icon_theme(&pkg, decl("bad.json")).unwrap_err().contains("unknown icon"));
        std::fs::write(dir.join("icons/evil.svg"), r#"<svg><script/></svg>"#).unwrap();
        std::fs::write(dir.join("evil.json"), r#"{"iconDefinitions":{"e":"icons/evil.svg"}}"#).unwrap();
        assert!(icon_theme(&pkg, decl("evil.json")).unwrap_err().contains("evil.svg"));
        assert!(icon_theme(&pkg, decl("../x.json")).is_err());
    }

    const SVG: &str = r#"<svg viewBox="0 0 16 16"><path d="M0 0h16v16z"/></svg>"#;

    fn theme_package(theme: &str) -> (tempfile::TempDir, Package) {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::create_dir_all(dir.join("icons")).unwrap();
        for icon in ["file", "folder", "folder-src", "folder-src-open", "rust", "rust-dark", "tests", "arrow"] {
            std::fs::write(dir.join(format!("icons/{icon}.svg")), SVG).unwrap();
        }
        std::fs::write(dir.join("theme.json"), theme).unwrap();
        let manifest = ide_extension::Manifest::parse(
            "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"",
        )
        .unwrap();
        let pkg = Package::new(manifest, dir.to_path_buf());
        (tmp, pkg)
    }

    fn load(theme: &str) -> Result<UiDecl, String> {
        let (_tmp, pkg) = theme_package(theme);
        let mut t = toml::Table::new();
        t.insert("id".into(), "m".into());
        t.insert("label".into(), "M".into());
        t.insert("path".into(), "theme.json".into());
        icon_theme(&pkg, toml::Value::Table(t))
    }

    fn with(extra: &str) -> String {
        format!(
            r#"{{"iconDefinitions":{{"file":"icons/file.svg","folder":"icons/folder.svg",
                "folder-src":"icons/folder-src.svg","folder-src-open":"icons/folder-src-open.svg",
                "rust":{{"light":"icons/rust.svg","dark":"icons/rust-dark.svg"}},
                "tests":"icons/tests.svg","arrow":"icons/arrow.svg"}},
                "file":"file","folder":"folder"{extra}}}"#
        )
    }

    const EXTENSIONS: &str = r#","patterns":[
        {"pattern":"^.*\\.rs$","icon":"rust","ignoreCase":true},
        {"pattern":"/tests?/","icon":"tests","path":true,"group":"tests"},
        {"pattern":"^src$","icon":"folder-src","target":"folder","openIcon":"folder-src-open"}],
        "overrides":{"chevron-right":"arrow","symbol-class":"rust"},
        "groups":[{"id":"tests","name":"Tests","enabled":false}],
        "choices":[{"id":"arrows","name":"Arrows","default":"plain","options":[
            {"id":"plain","name":"Default"},{"id":"material","name":"Material","overrides":{"chevron-down":"arrow"}}]}],
        "accent":true,"folderOpen":"folder-src-open""#;

    fn map_of(d: &UiDecl) -> serde_json::Value {
        serde_json::from_str(&d.assets.iter().find(|(k, _)| *k == map_asset("m")).unwrap().1).unwrap()
    }

    #[test]
    fn theme_extensions_reach_the_mapping() {
        let d = load(&with(EXTENSIONS)).unwrap();
        let map = map_of(&d);
        assert_eq!(
            map["patterns"],
            serde_json::json!([
                {"pattern":"^.*\\.rs$","icon":"rust","target":"file","path":false,"ignoreCase":true,"group":null,"openIcon":null},
                {"pattern":"/tests?/","icon":"tests","target":"file","path":true,"ignoreCase":false,"group":"tests","openIcon":null},
                {"pattern":"^src$","icon":"folder-src","target":"folder","path":false,"ignoreCase":false,"group":null,"openIcon":"folder-src-open"}
            ])
        );
        assert_eq!(map["overrides"], serde_json::json!({"chevron-right":"arrow","symbol-class":"rust"}));
        assert_eq!(map["groups"], serde_json::json!([{"id":"tests","name":"Tests","enabled":false}]));
        assert_eq!(map["choices"][0]["default"], "plain");
        assert_eq!(map["choices"][0]["options"][1]["overrides"], serde_json::json!({"chevron-down":"arrow"}));
        assert_eq!(map["choices"][0]["options"][0]["overrides"], serde_json::json!({}));
        assert_eq!(map["accent"], true);
        assert_eq!(map["folderOpen"], "folder-src-open");
        assert_eq!(d.json["icons"], 7);
        assert!(d.assets.iter().any(|(k, _)| *k == format!("{}rust", svg_prefix("m"))));
        assert!(d.assets.iter().any(|(k, _)| *k == format!("{}rust_dark", svg_prefix("m"))));
        assert!(d.files.iter().any(|f| f.ends_with("icons/rust-dark.svg")));
    }

    const SETTINGS_PAGE: &str =
        r#","settings":[{"title":"Packs","items":[{"option":"groups"},{"option":"choice","choice":"arrows"}]}]"#;

    const PREVIEWS: &str = r#","groups":[{"id":"tests","name":"Tests","icon":"tests"},{"id":"plain","name":"Plain"}],
        "choices":[{"id":"arrows","name":"Arrows","default":"plain","options":[
            {"id":"plain","name":"Default","icon":"arrow"},{"id":"material","name":"Material"}]}]"#;

    #[test]
    fn setting_icons_reach_the_mapping_and_the_summary() {
        let d = load(&with(&format!("{PREVIEWS}{SETTINGS_PAGE}"))).unwrap();
        let groups = serde_json::json!([{"id":"tests","name":"Tests","enabled":true,"icon":"tests"},
            {"id":"plain","name":"Plain","enabled":true}]);
        let options =
            serde_json::json!([{"id":"plain","name":"Default","icon":"arrow"},{"id":"material","name":"Material"}]);
        let map = map_of(&d);
        assert_eq!(map["groups"], groups);
        assert_eq!(map["choices"][0]["options"][0]["icon"], "arrow");
        assert!(map["choices"][0]["options"][1].get("icon").is_none());
        let s = settings_of(&d).unwrap();
        assert_eq!(s["groups"], groups);
        assert_eq!(s["choices"][0]["options"], options);
    }

    #[test]
    fn setting_icons_must_be_icons_of_the_theme() {
        let cases = [
            (r#","groups":[{"id":"a","name":"A","icon":"nope"}]"#, "unknown icon"),
            (
                r#","choices":[{"id":"c","name":"C","default":"y","options":[{"id":"y","name":"Y","icon":"nope"}]}]"#,
                "unknown icon",
            ),
        ];
        for (extra, needle) in cases {
            let err = load(&with(extra)).err().unwrap_or_else(|| panic!("accepted: {extra}"));
            assert!(err.contains(needle), "{extra}: {err}");
        }
    }

    const FAMILIES: &str = r#","groups":[{"id":"alt-kt","name":"Kotlin alt","enabled":false},
            {"id":"alt-kt-2","name":"Kotlin alt 2"},{"id":"tests","name":"Tests"}],
        "choices":[{"id":"family-kt","name":"Kotlin","default":"base","options":[
            {"id":"base","name":"Base","icon":"rust"},
            {"id":"alt","name":"Alt","groups":["alt-kt"]},
            {"id":"alt-2","name":"Alt 2","groups":["alt-kt-2"]},
            {"id":"alt-again","name":"Alt 3","groups":["alt-kt"]}]}]"#;

    fn families_with(items: &str) -> Result<UiDecl, String> {
        load(&with(&format!(r#"{FAMILIES},"settings":[{{"title":"T","items":[{items}]}}]"#)))
    }

    #[test]
    fn choice_options_turn_groups_on() {
        let d = families_with(r#"{"option":"groups"},{"option":"choice","choice":"family-kt","presentation":"radio"}"#)
            .unwrap();
        let map = map_of(&d);
        assert_eq!(map["choices"][0]["options"][1]["groups"], serde_json::json!(["alt-kt"]));
        assert!(map["choices"][0]["options"][0].get("groups").is_none());
        assert_eq!(map["groups"].as_array().unwrap().len(), 3, "the mapping keeps every group");
        let s = settings_of(&d).unwrap();
        assert_eq!(s["groups"], serde_json::json!([{"id":"tests","name":"Tests","enabled":true}]));
        assert_eq!(s["settings"][0]["items"][1]["presentation"], "radio");
        assert!(s["settings"][0]["items"][0].get("presentation").is_none());
    }

    #[test]
    fn choice_option_groups_are_validated() {
        let choices = |a: &str, b: &str| {
            format!(
                r#","groups":[{{"id":"a","name":"A"}},{{"id":"b","name":"B"}}],"choices":[
                {{"id":"c1","name":"C1","default":"x","options":[{{"id":"x","name":"X","groups":{a}}}]}},
                {{"id":"c2","name":"C2","default":"y","options":[{{"id":"y","name":"Y","groups":{b}}}]}}]"#
            )
        };
        let one_choice = r#","groups":[{"id":"a","name":"A"}],"choices":[{"id":"c","name":"C","default":"x","options":[
            {"id":"x","name":"X","groups":["a"]},{"id":"y","name":"Y","groups":["a"]},{"id":"z","name":"Z"}]}]"#;
        assert!(load(&with(one_choice)).is_ok(), "several options of one choice may list a group");
        assert!(load(&with(&choices(r#"["a"]"#, r#"["b"]"#))).is_ok());
        let unknown =
            r#","choices":[{"id":"c","name":"C","default":"x","options":[{"id":"x","name":"X","groups":["a"]}]}]"#;
        let cases = [
            (choices(r#"["nope"]"#, "[]"), "unknown group"),
            (choices(r#"["a"]"#, r#"["a"]"#), "one choice"),
            (choices(r#"["a","a"]"#, "[]"), "duplicate"),
            (unknown.to_string(), "unknown group"),
        ];
        for (extra, needle) in cases {
            let err = load(&with(&extra)).err().unwrap_or_else(|| panic!("accepted: {extra}"));
            assert!(err.contains(needle), "{extra}: {err}");
        }
    }

    #[test]
    fn choices_are_limited_to_64() {
        let choices = |n: usize| {
            let one =
                |i: usize| format!(r#"{{"id":"c{i}","name":"C","default":"x","options":[{{"id":"x","name":"X"}}]}}"#);
            let all: Vec<String> = (0..n).map(one).collect();
            format!(r#","choices":[{}]"#, all.join(","))
        };
        assert!(load(&with(&choices(64))).is_ok());
        assert!(load(&with(&choices(65))).err().unwrap().contains("too many groups or choices"));
    }

    #[test]
    fn choice_presentation_is_validated() {
        for presentation in ["select", "radio", "segmented"] {
            let item = format!(r#"{{"option":"choice","choice":"family-kt","presentation":"{presentation}"}}"#);
            assert!(families_with(&item).is_ok(), "{presentation}");
        }
        let cases = [
            (r#"{"option":"choice","choice":"family-kt","presentation":"slider"}"#, "unknown variant"),
            (r#"{"option":"choice","choice":"family-kt","presentation":"Radio"}"#, "unknown variant"),
            (r#"{"option":"groups","presentation":"radio"}"#, "only for choice"),
            (r#"{"option":"hideFiles","label":"F","presentation":"radio"}"#, "only for choice"),
        ];
        for (item, needle) in cases {
            let err = families_with(item).err().unwrap_or_else(|| panic!("accepted: {item}"));
            assert!(err.contains(needle), "{item}: {err}");
        }
    }

    const FOLDER_CHOICE: &str = r#","choices":[{"id":"default-folder","name":"Default folder","default":"plain","options":[
            {"id":"plain","name":"Plain","icon":"folder"},
            {"id":"src","name":"Src","folder":"folder-src","folderExpanded":"folder-src-open","folderOpen":"folder-src-open"},
            {"id":"only","name":"Only","folder":"folder-src"}]}]"#;

    #[test]
    fn choice_options_set_the_default_folder_icons() {
        let map = map_of(&load(&with(FOLDER_CHOICE)).unwrap());
        let options = &map["choices"][0]["options"];
        assert_eq!(options[1]["folder"], "folder-src");
        assert_eq!(options[1]["folderExpanded"], "folder-src-open");
        assert_eq!(options[1]["folderOpen"], "folder-src-open");
        assert_eq!(options[2]["folder"], "folder-src");
        for key in ["folder", "folderExpanded", "folderOpen"] {
            assert!(options[0].get(key).is_none(), "{key} is only serialized when set");
        }
        assert!(options[2].get("folderExpanded").is_none());
        assert!(options[2].get("folderOpen").is_none());
    }

    #[test]
    fn choice_option_folder_icons_are_validated() {
        let option = |key: &str| {
            format!(
                r#","choices":[{{"id":"c","name":"C","default":"x","options":[{{"id":"x","name":"X","{key}":"nope"}}]}}]"#
            )
        };
        for key in ["folder", "folderExpanded", "folderOpen"] {
            let err = load(&with(&option(key))).err().unwrap_or_else(|| panic!("accepted {key}"));
            assert!(err.contains("unknown icon"), "{key}: {err}");
        }
    }

    #[test]
    fn only_one_choice_sets_folder_icons() {
        let two = |a: &str, b: &str| {
            format!(
                r#","choices":[
                {{"id":"c1","name":"C1","default":"x","options":[{{"id":"x","name":"X"{a}}}]}},
                {{"id":"c2","name":"C2","default":"y","options":[{{"id":"y","name":"Y"{b}}}]}}]"#
            )
        };
        let folder = r#","folder":"folder-src""#;
        let expanded = r#","folderExpanded":"folder-src-open""#;
        assert!(load(&with(&two(folder, ""))).is_ok());
        assert!(load(&with(&two("", folder))).is_ok());
        for (a, b) in [(folder, folder), (folder, expanded), (expanded, folder)] {
            let err = load(&with(&two(a, b))).err().unwrap_or_else(|| panic!("accepted: {a} {b}"));
            assert!(err.contains("only one choice") && err.contains("c1") && err.contains("c2"), "{err}");
        }
    }

    #[test]
    fn themes_without_extensions_keep_their_mapping() {
        let map = map_of(&load(&with("")).unwrap());
        assert_eq!(map["patterns"], serde_json::json!([]));
        assert_eq!(map["overrides"], serde_json::json!({}));
        assert_eq!(map["groups"], serde_json::json!([]));
        assert_eq!(map["choices"], serde_json::json!([]));
        assert_eq!(map["accent"], false);
        assert_eq!(map["roleFolderNames"], serde_json::json!([]));
    }

    #[test]
    fn role_folder_names_are_checked_and_reach_the_mapping() {
        let map = map_of(&load(&with(r#","roleFolderNames":["package","folder-source","gradle-module"]"#)).unwrap());
        assert_eq!(map["roleFolderNames"], serde_json::json!(["package", "folder-source", "gradle-module"]));
        let err = load(&with(r#","roleFolderNames":["folder-sources"]"#)).unwrap_err();
        assert!(err.contains("unknown folder role \"folder-sources\""), "{err}");
    }

    #[test]
    fn role_folder_names_reject_duplicates() {
        let err = load(&with(r#","roleFolderNames":["package","folder-source","package"]"#)).unwrap_err();
        assert!(err.contains("duplicate folder role \"package\""), "{err}");
    }

    #[test]
    fn role_folder_names_errors_name_the_file_and_key() {
        let err = load(&with(r#","roleFolderNames":["nope"]"#)).unwrap_err();
        assert!(err.contains("theme.json (roleFolderNames)"), "{err}");
        let err = load(&with(r#","roleFolderNames":["package","package"]"#)).unwrap_err();
        assert!(err.contains("theme.json (roleFolderNames)"), "{err}");
        // Role names are exact: no trimming, no case folding.
        for bad in ["", " package", "Package", "folder-source "] {
            let err = load(&with(&format!(r#","roleFolderNames":[{bad:?}]"#))).unwrap_err();
            assert!(err.contains("unknown folder role"), "{bad:?}: {err}");
        }
    }

    #[test]
    fn role_folder_names_must_be_a_list_of_strings() {
        for extra in [
            r#","roleFolderNames":"package""#,
            r#","roleFolderNames":{"package":true}"#,
            r#","roleFolderNames":[1]"#,
            r#","roleFolderNames":[null]"#,
            r#","roleFolderNames":[["package"]]"#,
            r#","roleFolderNames":null"#,
            r#","roleFolderNames":true"#,
        ] {
            let err = load(&with(extra)).err().unwrap_or_else(|| panic!("accepted: {extra}"));
            assert!(err.contains("theme.json"), "{extra}: {err}");
            assert!(err.contains("invalid type"), "{extra}: {err}");
        }
        // The key is camelCase only.
        let err = load(&with(r#","role_folder_names":["package"]"#)).unwrap_err();
        assert!(err.contains("unknown field"), "{err}");
    }

    #[test]
    fn every_folder_role_is_accepted() {
        let all = serde_json::to_string(FOLDER_ROLES).unwrap();
        let map = map_of(&load(&with(&format!(r#","roleFolderNames":{all}"#))).unwrap());
        assert_eq!(map["roleFolderNames"], serde_json::json!(FOLDER_ROLES));
        let unique: BTreeSet<_> = FOLDER_ROLES.iter().collect();
        assert_eq!(unique.len(), FOLDER_ROLES.len(), "FOLDER_ROLES has duplicates");
        assert!(load(&with(r#","roleFolderNames":[]"#)).is_ok());
    }

    #[test]
    fn role_folder_names_count_toward_the_mapping_limit() {
        let names: Vec<String> = (0..MAX_MAPPINGS).map(|i| format!("n{i}")).collect();
        let folder_names: String = names.iter().map(|n| format!("{n:?}:\"folder\"")).collect::<Vec<_>>().join(",");
        // Exactly at the limit with one role over it.
        let theme = with(&format!(r#","folderNames":{{{folder_names}}},"roleFolderNames":["package"]"#));
        let err = load(&theme).unwrap_err();
        assert!(err.contains("more than 20000 mappings"), "{err}");
        // One mapping fewer fits.
        let fewer: String = names[1..].iter().map(|n| format!("{n:?}:\"folder\"")).collect::<Vec<_>>().join(",");
        assert!(load(&with(&format!(r#","folderNames":{{{fewer}}},"roleFolderNames":["package"]"#))).is_ok());
        // A huge list is rejected (by the limit or as duplicates) rather than accepted.
        let big = vec!["package"; MAX_MAPPINGS + 1].join("\",\"");
        let err = load(&with(&format!(r#","roleFolderNames":["{big}"]"#))).unwrap_err();
        assert!(err.contains("more than 20000 mappings"), "{err}");
    }

    #[test]
    fn theme_extensions_are_validated() {
        let cases = [
            (r#","patterns":[{"pattern":"x","icon":"nope"}]"#, "unknown icon"),
            (r#","patterns":[{"pattern":"(a+)+$","icon":"rust"}]"#, "repeated group"),
            (r#","patterns":[{"pattern":"(","icon":"rust"}]"#, "invalid pattern"),
            (r#","patterns":[{"pattern":"x","icon":"rust","group":"nope"}]"#, "unknown group"),
            (r#","patterns":[{"pattern":"x","icon":"rust","openIcon":"tests"}]"#, "openIcon"),
            (r#","patterns":[{"pattern":"x","icon":"folder","target":"folder","openIcon":"nope"}]"#, "unknown icon"),
            (r#","patterns":[{"pattern":"x","icon":"rust","priority":1}]"#, "unknown field"),
            (r#","overrides":{"chevron-right":"nope"}"#, "unknown icon"),
            (r#","folderOpen":"nope""#, "unknown icon"),
            (r#","overrides":{"Chevron":"rust"}"#, "invalid overridden icon"),
            (r#","groups":[{"id":"a","name":" "}]"#, "name"),
            (r#","groups":[{"id":"a","name":"A"},{"id":"a","name":"B"}]"#, "duplicate"),
            (r#","choices":[{"id":"c","name":"C","default":"x","options":[{"id":"y","name":"Y"}]}]"#, "default"),
            (r#","choices":[{"id":"c","name":"C","default":"y","options":[]}]"#, "options"),
            (
                r#","choices":[{"id":"c","name":"C","default":"y","options":[{"id":"y","name":"Y","overrides":{"a":"nope"}}]}]"#,
                "unknown icon",
            ),
        ];
        for (extra, needle) in cases {
            let err = load(&with(extra)).err().unwrap_or_else(|| panic!("accepted: {extra}"));
            assert!(err.contains(needle), "{extra}: {err}");
        }
        let dark_id = r#"{"iconDefinitions":{"x_dark":"icons/rust.svg"}}"#;
        assert!(load(dark_id).unwrap_err().contains("_dark"));
    }

    const SETTINGS: &str = r##","settings":[
        {"title":"Toggle","items":[
            {"option":"hideFiles","label":"Enable file icons","hint":"Files","invert":true},
            {"option":"hollowFolders","label":"Hollow"},
            {"option":"fileIconsForCode","label":"File icons for code","hint":"Kotlin and Java"}]},
        {"title":"Packs","items":[{"option":"groups","columns":2}]},
        {"title":"Other","items":[
            {"option":"choice","choice":"arrows"},
            {"option":"accent","label":"Accent","default":"#009688"},
            {"option":"saturation","label":"Saturation","default":10}]}]"##;

    fn settings_of(d: &UiDecl) -> Option<serde_json::Value> {
        d.assets.iter().find(|(k, _)| *k == settings_asset("m")).map(|(_, v)| serde_json::from_str(v).unwrap())
    }

    #[test]
    fn theme_settings_get_their_own_asset() {
        let d = load(&with(&format!("{EXTENSIONS}{SETTINGS}"))).unwrap();
        let s = settings_of(&d).unwrap();
        assert_eq!(s["accent"], true);
        assert_eq!(s["groups"], serde_json::json!([{"id":"tests","name":"Tests","enabled":false}]));
        assert_eq!(
            s["choices"],
            serde_json::json!([{"id":"arrows","name":"Arrows","default":"plain","options":[
                {"id":"plain","name":"Default"},{"id":"material","name":"Material"}]}])
        );
        assert!(s["groups"][0].get("icon").is_none());
        assert_eq!(s["settings"][0]["title"], "Toggle");
        assert_eq!(
            s["settings"][0]["items"][0],
            serde_json::json!({"option":"hideFiles","label":"Enable file icons","hint":"Files","invert":true,
                "choice":null,"columns":null,"default":null})
        );
        assert_eq!(
            s["settings"][0]["items"][2],
            serde_json::json!({"option":"fileIconsForCode","label":"File icons for code","hint":"Kotlin and Java",
                "invert":false,"choice":null,"columns":null,"default":null})
        );
        assert_eq!(s["settings"][2]["items"][1]["default"], "#009688");
        assert_eq!(s["settings"][2]["items"][2]["default"], 10);
        assert!(settings_of(&load(&with(EXTENSIONS)).unwrap()).is_none());
    }

    #[test]
    fn file_icons_for_code_is_a_flag_option() {
        let section = |items: &str| with(&format!(r#"{EXTENSIONS},"settings":[{{"title":"T","items":[{items}]}}]"#));
        load(&section(r#"{"option":"fileIconsForCode","label":"F"}"#)).unwrap();
        let inverted = load(&section(r#"{"option":"fileIconsForCode","label":"F","invert":true}"#)).unwrap();
        assert_eq!(settings_of(&inverted).unwrap()["settings"][0]["items"][0]["invert"], true);
        assert!(load(&section(r#"{"option":"fileIconsForCode"}"#)).unwrap_err().contains("label"));
        assert!(
            load(&section(r#"{"option":"fileIconsForCode","label":"F","default":1}"#)).unwrap_err().contains("default")
        );
    }

    #[test]
    fn theme_settings_are_validated() {
        let section = |items: &str| with(&format!(r#"{EXTENSIONS},"settings":[{{"title":"T","items":[{items}]}}]"#));
        let cases = [
            (section(r#"{"option":"nope","label":"X"}"#), "unknown variant"),
            (section(r#"{"option":"hideFiles"}"#), "label"),
            (section(r#"{"option":"hideFiles","label":" "}"#), "label"),
            (section(r#"{"option":"choice","choice":"nope"}"#), "unknown choice"),
            (section(r#"{"option":"choice"}"#), "choice"),
            (section(r#"{"option":"groups","columns":9}"#), "columns"),
            (section(r#"{"option":"saturation","label":"S"}"#), "default"),
            (section(r#"{"option":"saturation","label":"S","default":50}"#), "default"),
            (section(r##"{"option":"opacity","label":"O","default":"#000000"}"##), "default"),
            (section(r#"{"option":"monochrome","label":"M","default":"red"}"#), "default"),
            (section(r#"{"option":"saturation","label":"S","default":5,"invert":true}"#), "invert"),
            (section(r#"{"option":"hideFiles","label":"F","extra":1}"#), "unknown field"),
            (with(&format!(r#"{EXTENSIONS},"settings":[{{"title":"","items":[]}}]"#)), "title"),
            (
                with(r##","settings":[{"title":"T","items":[{"option":"accent","label":"A","default":"#000000"}]}]"##),
                "accent",
            ),
        ];
        for (theme, needle) in cases {
            let err = load(&theme).err().unwrap_or_else(|| panic!("accepted: {theme}"));
            assert!(err.contains(needle), "{theme}: {err}");
        }
    }
}
