//! Local fallback for projects without a custom `.openidea` or `.idea` icon.
use quick_xml::{Reader, events::Event};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

const MAX_BYTES: u64 = 256 * 1024;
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

/// Do not follow links in either an entry page or the image it names.
fn metadata(path: &Path) -> Option<fs::Metadata> {
    let meta = path.symlink_metadata().ok()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return None; // Includes directory junctions.
        }
    }
    Some(meta)
}

fn subdir(root: &Path, relative: &Path) -> Option<PathBuf> {
    let mut dir = root.to_owned();
    for component in relative.components() {
        match component {
            Component::CurDir => continue,
            Component::Normal(name) => dir.push(name),
            _ => return None,
        }
        if !metadata(&dir)?.is_dir() {
            return None;
        }
    }
    Some(dir)
}

fn read(path: &Path) -> Option<Vec<u8>> {
    let meta = metadata(path)?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path).ok()?.take(MAX_BYTES + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= MAX_BYTES).then_some(bytes)
}

fn image(path: &Path) -> Option<String> {
    let mime = ide_vfs::image_mime(path)?;
    let bytes = read(path)?;
    let valid = match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/x-icon" => bytes.starts_with(&[0, 0, 1, 0]),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/svg+xml" => {
            let mut reader = Reader::from_str(std::str::from_utf8(&bytes).ok()?);
            loop {
                match reader.read_event().ok()? {
                    Event::Start(tag) | Event::Empty(tag) => break tag.name().as_ref() == "svg",
                    Event::Eof => return None,
                    _ => continue,
                }
            }
        }
        _ => false,
    };
    valid.then(|| format!("data:{mime};base64,{}", ide_vfs::base64(&bytes)))
}

fn linked_image(root: &Path, page_dir: &Path, href: &str) -> Option<String> {
    let href = href.trim().split(['?', '#']).next()?;
    // A leading slash is web-root relative. Never follow a URL, drive prefix or UNC path.
    if href.is_empty() || href.starts_with("//") || href.contains([':', '\\']) || href.len() > 1024 {
        return None;
    }
    let relative = Path::new(href.trim_start_matches('/'));
    let name = relative.file_name()?;
    let parent = relative.parent()?;
    let at = |base: &Path| image(&subdir(base, parent)?.join(name));
    if !href.starts_with('/')
        && let Some(icon) = at(page_dir)
    {
        return Some(icon);
    }
    subdir(root, Path::new("public")).and_then(|public| at(&public)).or_else(|| at(root))
}

fn declared_icon(root: &Path, page_dir: &Path) -> Option<String> {
    let bytes = read(&page_dir.join("index.html"))?;
    let mut reader = Reader::from_str(std::str::from_utf8(&bytes).ok()?);
    reader.config_mut().check_end_names = false; // HTML void elements have no closing tag.
    let mut remaining = 8;
    while remaining > 0 {
        let tag = match reader.read_event().ok()? {
            Event::Start(tag) | Event::Empty(tag) if tag.name().as_ref().eq_ignore_ascii_case("link") => tag,
            Event::Eof => break,
            _ => continue,
        };
        let attr = |key: &str| {
            tag.html_attributes().flatten().find(|a| a.key.as_ref().eq_ignore_ascii_case(key)).map(|a| a.value)
        };
        if attr("rel").is_some_and(|rel| rel.split_ascii_whitespace().any(|v| v.eq_ignore_ascii_case("icon")))
            && let Some(href) = attr("href")
        {
            remaining -= 1;
            if let Some(icon) = linked_image(root, page_dir, &href) {
                return Some(icon);
            }
        }
    }
    None
}

/// Prefer conventional filenames over icons declared in an entry page. Never scan the project tree.
pub fn detect(root: &Path) -> Option<String> {
    if !root.is_absolute() || !ide_vfs::on_local_drive(root) || !metadata(root)?.is_dir() {
        return None;
    }
    for stem in ICON_STEMS {
        let stem = Path::new(stem);
        let Some(dir) = subdir(root, stem.parent()?) else { continue };
        let path = dir.join(stem.file_name()?);
        for ext in ["png", "webp", "ico", "svg", "jpg", "jpeg", "gif"] {
            if let Some(icon) = image(&path.with_extension(ext)) {
                return Some(icon);
            }
        }
    }
    ["", "public", "src"].iter().find_map(|dir| declared_icon(root, &subdir(root, Path::new(dir))?))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SVG: &str = r#"<svg xmlns="http://www.w3.org/2000/svg"/>"#;

    #[test]
    fn prefers_a_conventional_icon_and_skips_oversized_or_invalid_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("public")).unwrap();
        fs::write(root.join("favicon.png"), "not an image").unwrap();
        fs::write(root.join("favicon.svg"), format!("{SVG}{}", " ".repeat(MAX_BYTES as usize))).unwrap();
        fs::write(root.join("public/favicon.ico"), [0, 0, 1, 0, 1, 0]).unwrap();
        fs::write(root.join("logo.svg"), SVG).unwrap();
        assert_eq!(detect(root).as_deref(), Some("data:image/x-icon;base64,AAABAAEA"));
        fs::remove_file(root.join("public/favicon.ico")).unwrap();
        assert_eq!(detect(root), Some(format!("data:image/svg+xml;base64,{}", ide_vfs::base64(SVG.as_bytes()))));
    }

    #[test]
    fn finds_an_app_icon_without_a_web_entry_point() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src-tauri/icons")).unwrap();
        fs::write(root.join("src-tauri/icons/icon.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        assert_eq!(detect(root).as_deref(), Some("data:image/png;base64,iVBORw0KGgo="));
    }

    #[test]
    fn resolves_local_links_relative_to_the_entry_page_or_public_directory() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("src")).unwrap();
        fs::create_dir_all(root.join("public/img")).unwrap();
        fs::write(root.join("src/mark.svg"), SVG).unwrap();
        fs::write(root.join("public/img/mark.webp"), b"RIFF\0\0\0\0WEBP").unwrap();
        fs::write(root.join("src/index.html"), r#"<LINK href='./mark.svg?v=2#logo' REL='shortcut ICON'>"#).unwrap();
        assert!(detect(root).unwrap().starts_with("data:image/svg+xml;base64,"));
        fs::write(
            root.join("index.html"),
            r#"
            <!-- <link rel="icon" href="src/mark.svg"> -->
            <link rel="stylesheet" href="src/mark.svg">
            <link rel="icon" href="https://example.org/mark.svg">
            <link rel="icon" href="/img/mark.webp" />"#,
        )
        .unwrap();
        assert!(detect(root).unwrap().starts_with("data:image/webp;base64,"));
    }

    #[test]
    fn rejects_external_links_and_paths_outside_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        fs::create_dir(&root).unwrap();
        fs::write(dir.path().join("outside.svg"), SVG).unwrap();
        fs::write(root.join("mark.svg"), SVG).unwrap();
        for href in [
            "../outside.svg",
            "//mark.svg",
            r"\\host\mark.svg",
            "file:///mark.svg",
            "https://example.org/mark.svg",
            "C:/mark.svg",
        ] {
            fs::write(root.join("index.html"), format!(r#"<link rel="icon" href="{href}">"#)).unwrap();
            assert_eq!(detect(&root), None, "{href}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn skips_linked_files_and_directories() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        fs::create_dir(&root).unwrap();
        fs::write(dir.path().join("favicon.svg"), SVG).unwrap();
        fs::write(dir.path().join("index.html"), r#"<link rel="icon" href="mark.svg">"#).unwrap();
        fs::write(root.join("mark.svg"), SVG).unwrap();
        symlink("../favicon.svg", root.join("logo.svg")).unwrap();
        symlink("../index.html", root.join("index.html")).unwrap();
        symlink("..", root.join("public")).unwrap();
        assert_eq!(detect(&root), None);
    }
}
