//! Automatic project icon detection for project avatars.
//!
//! Uses only data URLs built from in-worktree image files or a GitHub owner avatar URL, so a
//! project cannot make the webview load an arbitrary URL through a custom icon.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashSet;
use std::path::Path;

/// Maximum size of an image file inlined as a `data:` URI (256 KiB).
const MAX_ICON_BYTES: u64 = 256 * 1024;
const MAX_SOURCE_BYTES: u64 = 256 * 1024;
const MAX_DATA_URL_LENGTH: usize = 400 * 1024;

/// Conventional icon locations, checked in order. Only image signatures are accepted, so an
/// unrelated file at one of these paths is skipped.
const ICON_STEMS: &[&str] = &[
    "favicon",
    "public/favicon",
    "app/favicon",
    "app/icon",
    "src/favicon",
    "src/app/icon",
    "assets/favicon",
    "assets/icon",
    "static/favicon",
    "logo",
    "public/logo",
    "public/icon",
    "assets/logo",
    "src-tauri/icons/icon",
    "app-icon",
    "icon",
];

const ICON_EXTENSIONS: &[&str] = &[".png", ".webp", ".ico", ".svg", ".jpg", ".jpeg", ".gif"];

/// Entry files that may declare their icon through a `<link>` tag or JSX props.
const ICON_SOURCE_FILES: &[&str] = &[
    "index.html",
    "public/index.html",
    "app/routes/__root.tsx",
    "src/routes/__root.tsx",
    "app/root.tsx",
    "src/root.tsx",
    "src/index.html",
];

/// An automatically detected project icon.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DetectedProjectIcon {
    pub src: String,
    /// `file` for an in-project image, `github` for the owner's avatar.
    pub source: String,
    /// Relative path of the image, or `owner/repo` for GitHub.
    pub label: String,
}

fn read_bounded(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    (bytes.len() as u64 <= limit).then_some(bytes)
}

/// Image MIME from the file's magic bytes, not its extension.
fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }
    if bytes.len() >= 4 && bytes[0] == 0 && bytes[1] == 0 && bytes[2] == 1 && bytes[3] == 0 {
        return Some("image/x-icon");
    }
    let start = bytes.iter().position(|b| !b.is_ascii_whitespace())?;
    let head = &bytes[start..bytes.len().min(start + 512)];
    let head = String::from_utf8_lossy(head).to_ascii_lowercase();
    if head.starts_with("<svg") || (head.starts_with("<?xml") && head.contains("<svg")) {
        return Some("image/svg+xml");
    }
    None
}

/// Resolves a worktree-relative path, refusing symlinks and anything that escapes `root`.
fn safe_join(root: &Path, relative: &str) -> Option<std::path::PathBuf> {
    let mut out = root.to_path_buf();
    for part in relative.split('/') {
        if part.is_empty() || part == "." || part.contains('\\') {
            continue;
        }
        if part == ".." {
            return None;
        }
        out.push(part);
    }
    // Reject a symlink in any component: a repo file must not redirect detection outside the worktree.
    let mut cursor = root.to_path_buf();
    for part in relative.split('/').filter(|p| !p.is_empty() && *p != "." && *p != "..") {
        cursor.push(part);
        if std::fs::symlink_metadata(&cursor).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return None;
        }
    }
    Some(out)
}

fn read_image_icon(root: &Path, relative_path: &str) -> Option<DetectedProjectIcon> {
    let path = safe_join(root, relative_path)?;
    let bytes = read_bounded(&path, MAX_ICON_BYTES)?;
    let mime = image_mime(&bytes)?;
    let src = format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes));
    (src.len() <= MAX_DATA_URL_LENGTH).then_some(DetectedProjectIcon {
        src,
        source: "file".into(),
        label: relative_path.into(),
    })
}

fn detect_conventional_image_icon(root: &Path) -> Option<DetectedProjectIcon> {
    for stem in ICON_STEMS {
        for extension in ICON_EXTENSIONS {
            let candidate = format!("{stem}{extension}");
            if let Some(icon) = read_image_icon(root, &candidate) {
                return Some(icon);
            }
        }
    }
    None
}

fn find_ci(haystack: &str, needle: &str, from: usize) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() || from > h.len() - n.len() {
        return None;
    }
    let mut i = from;
    while i + n.len() <= h.len() {
        if h[i..i + n.len()].iter().zip(n).all(|(a, b)| a.to_ascii_lowercase() == *b) {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// Parse `name=value` attributes out of the text after `<link`.
fn parse_tag_attributes(tag: &str) -> Vec<(String, String)> {
    let bytes = tag.as_bytes();
    let mut attrs = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
            && bytes[i] != b'>'
        {
            i += 1;
        }
        let name = tag[start..i].to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let value = if bytes[i] == b'"' || bytes[i] == b'\'' {
            let quote = bytes[i];
            i += 1;
            let value_start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            let value = &tag[value_start..i];
            if i < bytes.len() {
                i += 1;
            }
            value
        } else {
            let value_start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                i += 1;
            }
            &tag[value_start..i]
        };
        if !name.is_empty() {
            attrs.push((name, value.to_string()));
        }
    }
    attrs
}

fn extract_html_icon_href(source: &str) -> Option<String> {
    let mut from = 0;
    while let Some(start) = find_ci(source, "<link", from) {
        let after = start + 5;
        if source.as_bytes().get(after).is_some_and(|b| is_word_byte(*b)) {
            from = after;
            continue;
        }
        let closing = find_ci(source, ">", after)?;
        let tag = &source[after..closing];
        let attrs = parse_tag_attributes(tag);
        let rel = attrs.iter().find(|(name, _)| name == "rel").map(|(_, value)| value.trim().to_ascii_lowercase());
        if matches!(rel.as_deref(), Some("icon") | Some("shortcut icon"))
            && let Some((_, href)) = attrs.iter().find(|(name, _)| name == "href")
        {
            let href = href.trim();
            if !href.is_empty() {
                return Some(href.to_string());
            }
        }
        from = closing + 1;
    }
    None
}

fn find_object_prop_string(chunk: &str, name: &str) -> Option<String> {
    let bytes = chunk.as_bytes();
    let mut from = 0;
    while let Some(start) = find_ci(chunk, name, from) {
        let before_ok = start == 0 || !is_word_byte(bytes[start - 1]);
        let after = start + name.len();
        if !before_ok || bytes.get(after).is_some_and(|b| is_word_byte(*b)) {
            from = after;
            continue;
        }
        let mut i = after;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if bytes.get(i) != Some(&b':') {
            from = after;
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        match bytes.get(i) {
            Some(&quote) if quote == b'"' || quote == b'\'' => {
                i += 1;
                let value_start = i;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                return Some(chunk[value_start..i].trim().to_string());
            }
            _ => {
                from = after;
            }
        }
    }
    None
}

fn extract_object_icon_href(source: &str) -> Option<String> {
    let mut start = 0;
    while start <= source.len() {
        let end = source[start..].find('}').map(|index| start + index).unwrap_or(source.len());
        let chunk = &source[start..end];
        let rel = find_object_prop_string(chunk, "rel");
        if matches!(
            rel.as_deref().map(|value| value.to_ascii_lowercase()).as_deref(),
            Some("icon") | Some("shortcut icon")
        ) && let Some(href) = find_object_prop_string(chunk, "href")
            && !href.is_empty()
        {
            return Some(href);
        }
        if end == source.len() {
            break;
        }
        start = end + 1;
    }
    None
}

fn extract_icon_href(source: &str) -> Option<String> {
    extract_html_icon_href(source).or_else(|| extract_object_icon_href(source))
}

/// Turn an icon href into a safe worktree-relative path.
fn normalize_icon_href(href: &str) -> Option<(String, bool)> {
    let trimmed = href.trim();
    if trimmed.is_empty() || trimmed.starts_with("//") {
        return None;
    }
    // Reject anything with a URL scheme or a Windows drive prefix.
    if let Some(colon) = trimmed.find(':') {
        let prefix = &trimmed[..colon];
        let mut chars = prefix.chars();
        if chars.next().is_some_and(|c| c.is_ascii_alphabetic())
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
        {
            return None;
        }
    }
    let root_relative = trimmed.starts_with('/');
    let path_only = trimmed.split(['?', '#']).next().unwrap_or("");
    let path_only = path_only.trim_start_matches('/').replace('\\', "/");
    let parts: Vec<&str> = path_only.split('/').filter(|part| !part.is_empty() && *part != ".").collect();
    if parts.is_empty() || parts.contains(&"..") {
        return None;
    }
    Some((parts.join("/"), root_relative))
}

fn posix_dirname(path: &str) -> Option<&str> {
    let index = path.rfind('/')?;
    let dir = &path[..index];
    (!dir.is_empty()).then_some(dir)
}

fn icon_href_candidates(href: &str, source_file: &str) -> Vec<String> {
    let Some((path, root_relative)) = normalize_icon_href(href) else {
        return Vec::new();
    };
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |candidate: String| {
        if seen.insert(candidate.clone()) {
            candidates.push(candidate);
        }
    };
    if !root_relative && let Some(dir) = posix_dirname(source_file) {
        push(format!("{dir}/{path}"));
    }
    push(format!("public/{path}"));
    push(path);
    candidates
}

fn detect_declared_icon(root: &Path) -> Option<DetectedProjectIcon> {
    for source_file in ICON_SOURCE_FILES {
        let Some(bytes) = read_bounded(&root.join(source_file), MAX_SOURCE_BYTES) else {
            continue;
        };
        let source = String::from_utf8_lossy(&bytes);
        let Some(href) = extract_icon_href(&source) else {
            continue;
        };
        for candidate in icon_href_candidates(&href, source_file) {
            if let Some(icon) = read_image_icon(root, &candidate) {
                return Some(icon);
            }
        }
    }
    None
}

/// Only `github.com` (and its `www.` alias) gets an owner avatar URL: the icon is a public avatar,
/// not a URL controlled by the project's files.
fn valid_github_owner(owner: &str) -> bool {
    !owner.is_empty()
        && owner.len() <= 39
        && owner.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !owner.starts_with('-')
        && !owner.ends_with('-')
}

fn parse_remote_slug(url: &str) -> Option<(String, String, String)> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (host, path) = if let Some((_, rest)) = trimmed.split_once("://") {
        let authority = rest.split('/').next().unwrap_or("");
        let host = authority.rsplit('@').next().unwrap_or("").split(':').next().unwrap_or("").to_ascii_lowercase();
        let path = rest.split_once('/').map(|(_, tail)| tail).unwrap_or("");
        (host, path)
    } else {
        let (before, after) = trimmed.split_once(':')?;
        let host = before.rsplit('@').next()?.to_ascii_lowercase();
        (host, after)
    };
    if host != "github.com" && host != "www.github.com" {
        return None;
    }
    let path = path.split(['?', '#']).next().unwrap_or("");
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    if parts.len() < 2 || !valid_github_owner(parts[0]) {
        return None;
    }
    let owner = parts[0].to_string();
    let repo = parts[1].strip_suffix(".git").unwrap_or(parts[1]).to_string();
    if repo.is_empty() || !repo.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')) {
        return None;
    }
    Some((host, owner, repo))
}

fn git_remote_url(root: &Path, name: &str) -> Option<String> {
    let repo = gix::discover(root).ok()?;
    // Only the repo's own config, not global `url.*.insteadOf` rewrites or includes.
    let config = repo.config_snapshot();
    let key = format!("remote.{name}.url");
    let url = config.string(key.as_str())?;
    Some(String::from_utf8_lossy(&url).into_owned())
}

fn github_avatar_icon(root: &Path) -> Option<DetectedProjectIcon> {
    let origin = git_remote_url(root, "origin").and_then(|url| parse_remote_slug(&url))?;
    // Same-name forks use the parent avatar; renamed forks keep their own.
    let upstream = git_remote_url(root, "upstream").and_then(|url| parse_remote_slug(&url));
    let (_, owner, repo) = match upstream {
        Some(parent) if !parent.2.eq_ignore_ascii_case(&origin.2) => origin,
        Some(parent) => parent,
        None => origin,
    };
    Some(DetectedProjectIcon {
        src: format!("https://github.com/{owner}.png?size=64"),
        source: "github".into(),
        label: format!("{owner}/{repo}"),
    })
}

/// Detect a project's icon for `root`: a conventional or declared image, then a GitHub avatar.
pub fn detect(root: &Path) -> Option<DetectedProjectIcon> {
    if !root.is_dir() {
        return None;
    }
    detect_conventional_image_icon(root).or_else(|| detect_declared_icon(root)).or_else(|| github_avatar_icon(root))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "openidea-project-icon-{}-{}-{}",
            name,
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    const PNG_BYTES: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0, 0, 0, 0, 0];

    #[test]
    fn detects_conventional_png_as_data_uri() {
        let dir = temp_dir("png");
        std::fs::create_dir_all(dir.join("public")).unwrap();
        std::fs::write(dir.join("public/favicon.png"), PNG_BYTES).unwrap();
        let icon = detect(&dir).unwrap();
        assert_eq!(icon.source, "file");
        assert_eq!(icon.label, "public/favicon.png");
        assert!(icon.src.starts_with("data:image/png;base64,"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn skips_files_that_are_not_images() {
        let dir = temp_dir("not-image");
        std::fs::write(dir.join("logo.png"), b"plain text").unwrap();
        assert!(detect(&dir).is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn follows_icon_link_in_entry_html() {
        let dir = temp_dir("html");
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(
            dir.join("index.html"),
            r#"<html><head><link rel="icon" href="/assets/icon.webp?v=2"></head></html>"#,
        )
        .unwrap();
        let webp = b"RIFF\x00\x00\x00\x00WEBP";
        std::fs::write(dir.join("assets/icon.webp"), webp).unwrap();
        let icon = detect(&dir).unwrap();
        assert_eq!(icon.label, "assets/icon.webp");
        assert!(icon.src.starts_with("data:image/webp;base64,"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_hrefs_leaving_the_worktree() {
        assert!(normalize_icon_href("../secret.png").is_none());
        assert!(normalize_icon_href("https://cdn.example.com/icon.png").is_none());
        assert!(normalize_icon_href("//cdn.example.com/icon.png").is_none());
        assert_eq!(normalize_icon_href("/assets/icon.png?v=1").unwrap(), ("assets/icon.png".to_string(), true));
    }

    #[test]
    fn github_remote_becomes_owner_avatar() {
        let dir = temp_dir("github");
        let repo = gix::init(&dir).unwrap();
        drop(repo);
        std::fs::write(dir.join(".git/config"), "[remote \"origin\"]\n\turl = git@github.com:Anfioo/openidea.git\n")
            .unwrap();
        let icon = detect(&dir).unwrap();
        assert_eq!(icon.source, "github");
        assert_eq!(icon.src, "https://github.com/Anfioo.png?size=64");
        assert_eq!(icon.label, "Anfioo/openidea");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn same_name_fork_uses_upstream_owner() {
        let dir = temp_dir("fork");
        let repo = gix::init(&dir).unwrap();
        drop(repo);
        std::fs::write(
            dir.join(".git/config"),
            concat!(
                "[remote \"origin\"]\n\turl = https://github.com/someone/openidea.git\n",
                "[remote \"upstream\"]\n\turl = https://github.com/l0ng-ai/openidea.git\n",
            ),
        )
        .unwrap();
        let icon = detect(&dir).unwrap();
        assert_eq!(icon.src, "https://github.com/l0ng-ai.png?size=64");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn non_github_remote_has_no_avatar() {
        let dir = temp_dir("gitlab");
        let repo = gix::init(&dir).unwrap();
        drop(repo);
        std::fs::write(dir.join(".git/config"), "[remote \"origin\"]\n\turl = git@gitlab.com:someone/openidea.git\n")
            .unwrap();
        assert!(detect(&dir).is_none());
        let _ = std::fs::remove_dir_all(dir);
    }
}
