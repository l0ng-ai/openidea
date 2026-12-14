//! Unity `.asmdef` / `.asmref` GUID references.
//!
//! The JSON language server validates the file, but it cannot resolve Unity's
//! `GUID:<guid>` reference strings. A GUID is the name of the `.meta` file next
//! to the referenced asset, so a go-to-definition request on one is answered by
//! finding the `.meta` with that GUID under `Assets` or `Packages`.

use ide_core::{Location, Range};
use std::path::{Path, PathBuf};

/// The GUID around `offset` in an assembly definition, when the caret is on one.
pub(crate) fn guid_at(text: &str, offset: usize) -> Option<&str> {
    let offset = offset.min(text.len());
    let line_start = text[..offset].rfind('\n').map_or(0, |i| i + 1);
    let start = text[line_start..offset].rfind("GUID:")? + line_start;
    let id_start = start + "GUID:".len();
    let id = text.get(id_start..id_start + 32)?;
    if !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (id_start..=id_start + 32).contains(&offset).then_some(id)
}

/// The asset whose `.meta` file carries `guid`, in `Assets` or `Packages`.
pub(crate) fn asset_for_guid(root: &Path, guid: &str) -> Option<PathBuf> {
    for folder in ["Assets", "Packages"] {
        let dir = root.join(folder);
        if !dir.is_dir() {
            continue;
        }

        let mut walk = ignore::WalkBuilder::new(&dir);
        walk.hidden(false).ignore(false).git_ignore(false).git_global(false).git_exclude(false).parents(false);
        for entry in walk.build().flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("meta") {
                continue;
            }

            let Ok(text) = std::fs::read_to_string(path) else { continue };
            if text
                .lines()
                .any(|line| line.strip_prefix("guid:").is_some_and(|value| value.trim().eq_ignore_ascii_case(guid)))
            {
                return Some(path.with_extension(""));
            }
        }
    }

    None
}

/// The go-to-definition answer for a `GUID:` string in an `.asmdef` / `.asmref`.
pub(crate) async fn guid_navigation(root: PathBuf, path: &Path, text: &str, offset: usize) -> Option<Location> {
    if !is_assembly_file(path) {
        return None;
    }

    let guid = guid_at(text, offset)?.to_owned();
    let asset = tokio::task::spawn_blocking(move || asset_for_guid(&root, &guid)).await.ok().flatten()?;
    Some(Location { path: asset.into(), range: Range::default(), uri: None })
}

fn is_assembly_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("asmdef") || ext.eq_ignore_ascii_case("asmref"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const GUID: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn finds_a_guid_only_under_the_caret() {
        let text = r#"{"references": ["GUID:0123456789abcdef0123456789abcdef"]}"#;
        let start = text.find("GUID:").unwrap();
        assert_eq!(guid_at(text, start + 5), Some(GUID));
        assert_eq!(guid_at(text, start + 36), Some(GUID));
        assert_eq!(guid_at(text, start + 37), Some(GUID));
        assert_eq!(guid_at(text, start + 38), None);
        assert_eq!(guid_at(text, start), None);
        assert_eq!(guid_at(r#"{"references": ["Other"]}"#, 10), None);
    }

    #[test]
    fn rejects_a_guid_that_is_not_hex() {
        let text = r#"{"references": ["GUID:not-a-guid"]}"#;
        let start = text.find("GUID:").unwrap();
        assert_eq!(guid_at(text, start + 6), None);
    }

    #[tokio::test]
    async fn resolves_a_guid_to_its_asset() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let asset = root.join("Assets/Core/Game.asmdef");
        std::fs::create_dir_all(asset.parent().unwrap()).unwrap();
        std::fs::write(&asset, "{}").unwrap();
        std::fs::write(asset.with_extension("asmdef.meta"), format!("fileFormatVersion: 2\nguid: {GUID}\n")).unwrap();

        assert_eq!(asset_for_guid(root, GUID), Some(asset.clone()));
        assert_eq!(asset_for_guid(root, "ffffffffffffffffffffffffffffffff"), None);

        let text = format!(r#"{{"references": ["GUID:{GUID}"]}}"#);
        let offset = text.find("GUID:").unwrap() + 5;
        let location = guid_navigation(root.to_path_buf(), &asset, &text, offset).await.unwrap();
        assert_eq!(location.path, asset);
    }

    #[tokio::test]
    async fn ignores_files_that_are_not_assembly_definitions() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let path = root.join("Assets/ProjectSettings.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "").unwrap();
        assert!(
            guid_navigation(root.to_path_buf(), &path, r#"GUID:0123456789abcdef0123456789abcdef"#, 7).await.is_none()
        );
    }
}
