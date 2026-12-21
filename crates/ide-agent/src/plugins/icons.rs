//! Plugin icon and avatar resolution (HTTPS URLs, local data URIs, and GitHub fallbacks).

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use base64::Engine as _;
use serde_json::Value;

use super::{contained_join, safe_marketplace_subpath};

/// Maximum local icon file size inlined as a base64 `data:` URI (64 KiB).
pub(super) const MAX_INLINE_ICON_BYTES: usize = 64 * 1024;

/// Conventional icon file locations checked inside a plugin directory when no explicit icon is declared.
pub(super) const CONVENTIONAL_ICON_PATHS: &[&str] = &[
    ".claude-plugin/icon.png",
    ".claude-plugin/icon.svg",
    ".claude-plugin/icon.webp",
    ".plugin/icon.png",
    ".plugin/icon.svg",
    ".plugin/icon.webp",
    ".github/plugin/icon.png",
    ".github/plugin/icon.svg",
    ".github/plugin/icon.webp",
    ".codex-plugin/icon.png",
    ".codex-plugin/icon.svg",
    ".codex-plugin/icon.webp",
    "assets/logo.png",
    "assets/logo.svg",
    "assets/logo.webp",
    "assets/icon.png",
    "assets/icon.svg",
    "assets/icon.webp",
    "icon.png",
    "icon.svg",
    "icon.webp",
    "logo.png",
    "logo.svg",
    "logo.webp",
];

pub(super) fn safe_https_icon_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let rest = trimmed.strip_prefix("https://")?;
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let authority = rest.split('/').next().unwrap_or_default();
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    Some(trimmed.to_owned())
}

pub(super) fn icon_mime_for_path(path: &str) -> Option<&'static str> {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".png") {
        Some("image/png")
    } else if lower.ends_with(".svg") {
        Some("image/svg+xml")
    } else if lower.ends_with(".webp") {
        Some("image/webp")
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if lower.ends_with(".ico") {
        Some("image/x-icon")
    } else {
        None
    }
}

pub(super) fn encode_data_uri(mime: &str, bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() || bytes.len() > MAX_INLINE_ICON_BYTES {
        return None;
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some(format!("data:{mime};base64,{b64}"))
}

/// Reads an SVG or PNG file as a `data:` URI; the error says why the file cannot be used.
pub(crate) fn read_image_file(path: &Path) -> Result<String, String> {
    let unsupported = || "it is not an SVG or PNG image".to_owned();
    let mime = icon_mime_for_path(&path.to_string_lossy())
        .filter(|mime| matches!(*mime, "image/svg+xml" | "image/png"))
        .ok_or_else(unsupported)?;
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("it is not a file".into());
    }
    if meta.len() > MAX_INLINE_ICON_BYTES as u64 {
        return Err(format!("it is larger than {} KiB", MAX_INLINE_ICON_BYTES / 1024));
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let valid = match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        _ => bytes.windows(4).any(|w| w == b"<svg"),
    };
    if !valid {
        return Err(unsupported());
    }
    encode_data_uri(mime, &bytes).ok_or_else(unsupported)
}

pub(super) fn percent_encode_path_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        let unreserved = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(byte as char);
        } else {
            out.push('%');
            let hi = byte >> 4;
            let lo = byte & 0x0f;
            out.push(if hi < 10 { (b'0' + hi) as char } else { (b'A' + hi - 10) as char });
            out.push(if lo < 10 { (b'0' + lo) as char } else { (b'A' + lo - 10) as char });
        }
    }
    out
}

pub(super) fn github_raw_file_url(owner: &str, repo: &str, git_ref: &str, repo_path: &str) -> String {
    let enc_ref = git_ref.split('/').map(percent_encode_path_segment).collect::<Vec<_>>().join("/");
    let enc_path = repo_path.split('/').map(percent_encode_path_segment).collect::<Vec<_>>().join("/");
    format!("https://raw.githubusercontent.com/{owner}/{repo}/{enc_ref}/{enc_path}")
}

pub(super) fn is_valid_github_owner(owner: &str) -> bool {
    !owner.is_empty()
        && owner.len() <= 39
        && owner.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !owner.starts_with('-')
        && !owner.ends_with('-')
}

pub(super) fn github_owner_from_url(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
        .or_else(|| trimmed.strip_prefix("https://www.github.com/"))?;
    let owner = rest.split('/').next()?;
    is_valid_github_owner(owner).then_some(owner)
}

pub(super) fn github_owner_from_repo_slug(slug: &str) -> Option<&str> {
    let owner = slug.trim().split('/').next()?;
    is_valid_github_owner(owner).then_some(owner)
}

pub(super) fn github_owner_avatar(
    val: Option<&Value>,
    ext_repo: Option<&str>,
    fallback_owner: Option<&str>,
) -> Option<String> {
    if let Some(owner) = ext_repo.and_then(github_owner_from_repo_slug) {
        return Some(format!("https://github.com/{owner}.png?size=64"));
    }
    if let Some(v) = val {
        let candidate_urls = [
            v.get("repository").and_then(|r| r.get("url").or(Some(r))).and_then(Value::as_str),
            v.get("homepage").and_then(Value::as_str),
            v.pointer("/author/url").and_then(Value::as_str),
        ];
        for raw_url in candidate_urls.into_iter().flatten() {
            if let Some(owner) = github_owner_from_url(raw_url) {
                return Some(format!("https://github.com/{owner}.png?size=64"));
            }
        }
    }
    if let Some(owner) = fallback_owner.filter(|o| is_valid_github_owner(o)) {
        return Some(format!("https://github.com/{owner}.png?size=64"));
    }
    None
}

/// Resolves explicit icon references `(light, dark)` from a marketplace entry or plugin manifest,
/// skipping any invalid/unresolvable entries before picking light/dark variants.
pub(super) fn resolve_manifest_icon_refs(
    val: &Value,
    resolve: impl Fn(&str) -> Option<String>,
) -> (Option<String>, Option<String>) {
    if let Some(icons) = val.get("icons").and_then(Value::as_array) {
        let mut light: Option<String> = None;
        let mut dark: Option<String> = None;
        let mut unthemed: Option<String> = None;
        let mut first: Option<String> = None;
        for item in icons {
            let Some(obj) = item.as_object() else { continue };
            let Some(src) = obj.get("src").and_then(Value::as_str).and_then(&resolve) else {
                continue;
            };
            if first.is_none() {
                first = Some(src.clone());
            }
            match obj.get("theme").and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase()).as_deref() {
                Some("light") if light.is_none() => light = Some(src),
                Some("dark") if dark.is_none() => dark = Some(src),
                None | Some("") if unthemed.is_none() => unthemed = Some(src),
                _ => {}
            }
        }
        let resolved_light = light.or_else(|| unthemed.clone()).or(first);
        if resolved_light.is_some() {
            let resolved_dark = dark.or(unthemed).filter(|d| Some(d.as_str()) != resolved_light.as_deref());
            return (resolved_light, resolved_dark);
        }
    }

    if let Some(icon) = val.get("icon") {
        if let Some(resolved) = icon.as_str().and_then(&resolve) {
            return (Some(resolved), None);
        }
        if let Some(obj) = icon.as_object() {
            let light = obj.get("light").and_then(Value::as_str).and_then(&resolve);
            let dark = obj.get("dark").and_then(Value::as_str).and_then(&resolve);
            if light.is_some() || dark.is_some() {
                let eff_light = light.or_else(|| dark.clone());
                let eff_dark = dark.filter(|d| Some(d.as_str()) != eff_light.as_deref());
                return (eff_light, eff_dark);
            }
        }
    }

    for candidate in [
        val.get("logo"),
        val.pointer("/interface/logo"),
        val.pointer("/interface/composerIcon"),
        val.get("iconUrl"),
        val.get("icon_url"),
    ] {
        if let Some(resolved) = candidate.and_then(Value::as_str).and_then(&resolve) {
            return (Some(resolved), None);
        }
    }

    (None, None)
}

pub(super) fn join_repo_subpath(subpath: &str, rel: &str) -> String {
    if subpath.is_empty() { rel.to_owned() } else { format!("{subpath}/{rel}") }
}

pub(super) type RemoteRepoIconContext<'a> = (&'a str, &'a str, &'a str, &'a str, Option<&'a HashSet<&'a str>>);

pub(super) fn resolve_remote_icon_ref(raw: &str, in_repo: Option<RemoteRepoIconContext<'_>>) -> Option<String> {
    if let Some(https) = safe_https_icon_url(raw) {
        return Some(https);
    }
    let (owner, repo, git_ref, subpath, tree_paths) = in_repo?;
    let clean = safe_marketplace_subpath(raw).filter(|s| !s.is_empty())?;
    icon_mime_for_path(clean)?;
    let full = join_repo_subpath(subpath, clean);
    if let Some(paths) = tree_paths
        && !paths.contains(full.as_str())
    {
        return None;
    }
    Some(github_raw_file_url(owner, repo, git_ref, &full))
}

pub(super) fn resolve_remote_plugin_icons(
    val: Option<&Value>,
    in_repo: Option<RemoteRepoIconContext<'_>>,
    ext_repo: Option<&str>,
    fallback_owner: Option<&str>,
) -> (Option<String>, Option<String>) {
    if let Some(v) = val {
        let (light, dark) = resolve_manifest_icon_refs(v, |r| resolve_remote_icon_ref(r, in_repo));
        if light.is_some() || dark.is_some() {
            return (light, dark);
        }
    }

    if let Some((owner, repo, git_ref, subpath, Some(tree_paths))) = in_repo {
        for rel in CONVENTIONAL_ICON_PATHS {
            let full = join_repo_subpath(subpath, rel);
            if tree_paths.contains(full.as_str()) {
                return (Some(github_raw_file_url(owner, repo, git_ref, &full)), None);
            }
        }
    }

    (github_owner_avatar(val, ext_repo, fallback_owner), None)
}

pub(super) fn resolve_local_icon_ref(raw: &str, plugin_dir: &Path) -> Option<String> {
    if let Some(https) = safe_https_icon_url(raw) {
        return Some(https);
    }
    let clean = safe_marketplace_subpath(raw).filter(|s| !s.is_empty())?;
    let mime = icon_mime_for_path(clean)?;
    let path = contained_join(plugin_dir, clean).ok()?;
    let meta = std::fs::metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > MAX_INLINE_ICON_BYTES as u64 {
        return None;
    }
    let bytes = std::fs::read(&path).ok()?;
    encode_data_uri(mime, &bytes)
}

pub(super) fn resolve_local_plugin_icons(val: Option<&Value>, plugin_dir: &Path) -> (Option<String>, Option<String>) {
    if let Some(v) = val {
        let (light, dark) = resolve_manifest_icon_refs(v, |r| resolve_local_icon_ref(r, plugin_dir));
        if light.is_some() || dark.is_some() {
            return (light, dark);
        }
    }

    for rel in CONVENTIONAL_ICON_PATHS {
        if let Some(data_uri) = resolve_local_icon_ref(rel, plugin_dir) {
            return (Some(data_uri), None);
        }
    }

    (github_owner_avatar(val, None, None), None)
}

pub(super) fn resolve_subtree_icon_ref(
    raw: &str,
    file_map: &BTreeMap<String, &[u8]>,
    remote_repo: Option<(&str, &str, &str, &str)>,
) -> Option<String> {
    if let Some(https) = safe_https_icon_url(raw) {
        return Some(https);
    }
    let clean = safe_marketplace_subpath(raw).filter(|s| !s.is_empty())?;
    let mime = icon_mime_for_path(clean)?;
    let bytes = file_map.get(clean)?;
    if let Some((owner, repo, git_ref, subpath)) = remote_repo {
        let full = join_repo_subpath(subpath, clean);
        return Some(github_raw_file_url(owner, repo, git_ref, &full));
    }
    encode_data_uri(mime, bytes)
}

pub(super) fn resolve_subtree_icons(
    val: Option<&Value>,
    file_map: &BTreeMap<String, &[u8]>,
    remote_repo: Option<(&str, &str, &str, &str)>,
) -> (Option<String>, Option<String>) {
    if let Some(v) = val {
        let (light, dark) = resolve_manifest_icon_refs(v, |r| resolve_subtree_icon_ref(r, file_map, remote_repo));
        if light.is_some() || dark.is_some() {
            return (light, dark);
        }
    }

    for rel in CONVENTIONAL_ICON_PATHS {
        if let Some(bytes) = file_map.get(*rel)
            && let Some(mime) = icon_mime_for_path(rel)
        {
            if let Some((owner, repo, git_ref, subpath)) = remote_repo {
                let full = join_repo_subpath(subpath, rel);
                return (Some(github_raw_file_url(owner, repo, git_ref, &full)), None);
            }
            if let Some(data_uri) = encode_data_uri(mime, bytes) {
                return (Some(data_uri), None);
            }
        }
    }

    let fallback_owner = remote_repo.map(|(owner, _, _, _)| owner);
    (github_owner_avatar(val, None, fallback_owner), None)
}
