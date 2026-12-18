//! Unity YAML and `.asmdef` / `.asmref` GUID references.
//!
//! The language server validates the file, but it cannot resolve Unity's
//! `guid:` / `GUID:` reference strings. A GUID is the name of the `.meta` file
//! next to the referenced asset, so a go-to-definition request on one is
//! answered by finding the `.meta` with that GUID under `Assets`, `Packages`
//! or `Library/PackageCache`.

use ide_core::{Location, Range};
use std::path::{Path, PathBuf};

/// The GUID around `offset`, in the `GUID:` or `guid:` form, when the caret is on one.
pub(crate) fn guid_at(text: &str, offset: usize) -> Option<&str> {
    let offset = offset.min(text.len());
    let line_start = text[..offset].rfind('\n').map_or(0, |i| i + 1);
    let line = &text[line_start..offset];
    let start = line.rfind("GUID:").into_iter().chain(line.rfind("guid:")).max()?;
    let mut id_start = line_start + start + "guid:".len();
    while text.as_bytes().get(id_start).is_some_and(u8::is_ascii_whitespace) {
        id_start += 1;
    }
    let id = text.get(id_start..id_start + 32)?;
    if !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (id_start..=id_start + 32).contains(&offset).then_some(id)
}

/// The asset whose `.meta` file carries `guid`, in `Assets`, `Packages` or
/// `Library/PackageCache` (downloaded packages). The rest of `Library` is
/// generated state and is not searched.
pub(crate) fn asset_for_guid(root: &Path, guid: &str) -> Option<PathBuf> {
    for folder in ["Assets", "Packages", "Library/PackageCache"] {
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

/// The go-to-definition answer for a `GUID:` or `guid:` string in a Unity file.
pub(crate) async fn guid_navigation(root: PathBuf, path: &Path, text: &str, offset: usize) -> Option<Location> {
    if !is_unity_file(path) {
        return None;
    }

    let guid = guid_at(text, offset)?.to_owned();
    let asset = tokio::task::spawn_blocking(move || asset_for_guid(&root, &guid)).await.ok().flatten()?;
    Some(Location { path: asset.into(), range: Range::default(), uri: None })
}

/// The Unity project file that owns a newly created source file, when it can be determined.
///
/// Uses the nearest `.asmdef`/`.asmref` in the shared Unity project model, or the predefined
/// `Assembly-CSharp*` fallback assemblies when no definition governs the file. Returns `None`
/// when ownership is unclear, letting callers preserve the existing reload behavior.
pub(crate) fn owning_project(
    root: &Path,
    path: &Path,
    candidates: &[PathBuf],
    model: &ide_unity::model::UnityProjectModel,
) -> Option<PathBuf> {
    if !ide_unity::is_project(root) {
        return None;
    }
    let mut nearest: Option<(usize, std::collections::BTreeSet<Option<String>>)> = None;
    let entries = model
        .assemblies
        .iter()
        .map(|assembly| (assembly.path.as_str(), Some(assembly.name.clone())))
        .chain(model.asmrefs.iter().map(|asmref| (asmref.path.as_str(), asmref.reference.assembly.clone())));
    for (entry, owner) in entries {
        let Some(parent) = Path::new(entry).parent() else { continue };
        let dir = root.join(parent);
        if path == dir || !path.starts_with(&dir) {
            continue;
        }
        let depth = dir.components().count();
        match &mut nearest {
            Some((best, owners)) if depth < *best => {}
            Some((best, owners)) if depth == *best => {
                owners.insert(owner);
            }
            _ => nearest = Some((depth, std::collections::BTreeSet::from([owner]))),
        }
    }
    let assembly = match nearest {
        Some((_, owners)) if owners.len() == 1 => owners.into_iter().next().flatten()?,
        Some(_) => return None,
        None => default_unity_assembly_name(root, path)?.to_owned(),
    };
    project_for_assembly(candidates, &assembly)
}

fn project_for_assembly(candidates: &[PathBuf], assembly: &str) -> Option<PathBuf> {
    let mut matches = candidates.iter().filter(|project| {
        project.file_stem().and_then(|stem| stem.to_str()).is_some_and(|stem| stem.eq_ignore_ascii_case(assembly))
    });
    let found = matches.next()?.clone();
    matches.next().is_none().then_some(found)
}

fn default_unity_assembly_name(root: &Path, path: &Path) -> Option<&'static str> {
    let rel = path.strip_prefix(root.join("Assets")).ok()?;
    let parent = rel.parent()?;
    let (mut firstpass, mut editor) = (false, false);
    for part in parent.components() {
        match part.as_os_str().to_str()? {
            "Editor" => editor = true,
            "Plugins" | "Standard Assets" | "Pro Standard Assets" => firstpass = true,
            _ => {}
        }
    }
    Some(match (firstpass, editor) {
        (true, true) => "Assembly-CSharp-Editor-firstpass",
        (true, false) => "Assembly-CSharp-firstpass",
        (false, true) => "Assembly-CSharp-Editor",
        (false, false) => "Assembly-CSharp",
    })
}

fn is_unity_file(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|ext| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "asmdef"
                | "asmref"
                | "asset"
                | "scene"
                | "unity"
                | "prefab"
                | "mat"
                | "anim"
                | "controller"
                | "overridecontroller"
                | "lighting"
                | "shadervariants"
        )
    })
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

        let asset = format!("  m_Script: {{fileID: 11500000, guid: {GUID}, type: 3}}");
        let start = asset.find("guid:").unwrap();
        assert_eq!(guid_at(&asset, start + 6), Some(GUID));
    }

    fn unity_project() -> tempfile::TempDir {
        let temp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(temp.path().join("Assets")).unwrap();
        std::fs::create_dir_all(temp.path().join("ProjectSettings")).unwrap();
        std::fs::write(temp.path().join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.1f1\n")
            .unwrap();
        temp
    }

    fn assembly(name: &str, path: &str) -> ide_unity::model::UnityAssembly {
        ide_unity::model::UnityAssembly {
            name: name.into(),
            root_namespace: None,
            path: path.into(),
            guid: None,
            references: Vec::new(),
            include_platforms: Vec::new(),
            exclude_platforms: Vec::new(),
            auto_referenced: true,
        }
    }

    fn asmref(path: &str, target: Option<&str>) -> ide_unity::model::UnityAssemblyRef {
        ide_unity::model::UnityAssemblyRef {
            path: path.into(),
            guid: None,
            reference: ide_unity::model::UnityAssemblyReference {
                reference: "GUID:0123456789abcdef0123456789abcdef".into(),
                kind: ide_unity::model::UnityReferenceKind::Guid,
                resolved: target.is_some(),
                path: None,
                assembly: target.map(str::to_owned),
                guid: None,
            },
        }
    }

    #[test]
    fn owning_project_uses_the_nearest_asmdef_and_resolves_asmref() {
        let temp = unity_project();
        let root = temp.path();
        let model = ide_unity::model::UnityProjectModel {
            assemblies: vec![
                assembly("Outer", "Assets/Outer/Outer.asmdef"),
                assembly("Inner", "Assets/Outer/Inner/Inner.asmdef"),
                assembly("Game", "Assets/Game/Game.asmdef"),
            ],
            asmrefs: vec![asmref("Assets/Shared/Shared.asmref", Some("Game"))],
            ..Default::default()
        };
        let candidates = [
            root.join("Outer.csproj"),
            root.join("Inner.csproj"),
            root.join("Game.csproj"),
            root.join("Assembly-CSharp.csproj"),
        ];
        let owner = |path: &str| owning_project(root, &root.join(path), &candidates, &model);
        assert_eq!(owner("Assets/Outer/Code.cs"), Some(root.join("Outer.csproj")));
        assert_eq!(owner("Assets/Outer/Inner/Code.cs"), Some(root.join("Inner.csproj")));
        assert_eq!(owner("Assets/Shared/Code.cs"), Some(root.join("Game.csproj")));
        assert_eq!(owner("Assets/Unmapped/Code.cs"), Some(root.join("Assembly-CSharp.csproj")));
    }

    #[test]
    fn owning_project_uses_unity_default_assembly_fallbacks() {
        let temp = unity_project();
        let root = temp.path();
        let model = ide_unity::model::UnityProjectModel::default();
        let candidates = [
            root.join("Assembly-CSharp.csproj"),
            root.join("Assembly-CSharp-Editor.csproj"),
            root.join("Assembly-CSharp-firstpass.csproj"),
            root.join("Assembly-CSharp-Editor-firstpass.csproj"),
        ];
        let owner = |path: &str| owning_project(root, &root.join(path), &candidates, &model);
        assert_eq!(owner("Assets/Game.cs"), Some(root.join("Assembly-CSharp.csproj")));
        assert_eq!(owner("Assets/Scripts/Game.cs"), Some(root.join("Assembly-CSharp.csproj")));
        assert_eq!(owner("Assets/Editor/Tool.cs"), Some(root.join("Assembly-CSharp-Editor.csproj")));
        assert_eq!(owner("Assets/Scripts/Editor/Tool.cs"), Some(root.join("Assembly-CSharp-Editor.csproj")));
        assert_eq!(owner("Assets/Plugins/Plugin.cs"), Some(root.join("Assembly-CSharp-firstpass.csproj")));
        assert_eq!(
            owner("Assets/Plugins/Editor/PluginEditor.cs"),
            Some(root.join("Assembly-CSharp-Editor-firstpass.csproj"))
        );
        assert_eq!(owner("Packages/com.example/Tool.cs"), None);
        assert_eq!(owner("Tools/External.cs"), None);
    }

    #[test]
    fn owning_project_is_none_when_ownership_is_unclear() {
        let non_unity = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(non_unity.path().join("Assets")).unwrap();
        let candidates = [non_unity.path().join("Assembly-CSharp.csproj")];
        assert_eq!(
            owning_project(
                non_unity.path(),
                &non_unity.path().join("Assets/Game.cs"),
                &candidates,
                &ide_unity::model::UnityProjectModel::default(),
            ),
            None
        );

        let temp = unity_project();
        let root = temp.path();
        let candidates = [root.join("Assembly-CSharp.csproj")];
        let missing = ide_unity::model::UnityProjectModel {
            assemblies: vec![assembly("Missing", "Assets/Missing/Missing.asmdef")],
            ..Default::default()
        };
        assert_eq!(owning_project(root, &root.join("Assets/Missing/Code.cs"), &candidates, &missing), None);

        let unresolved = ide_unity::model::UnityProjectModel {
            asmrefs: vec![asmref("Assets/Shared/Shared.asmref", None)],
            ..Default::default()
        };
        assert_eq!(owning_project(root, &root.join("Assets/Shared/Code.cs"), &candidates, &unresolved), None);

        let duplicate = [root.join("Game.csproj"), root.join("Nested/Game.csproj")];
        let model = ide_unity::model::UnityProjectModel {
            assemblies: vec![assembly("Game", "Assets/Game/Game.asmdef")],
            ..Default::default()
        };
        assert_eq!(owning_project(root, &root.join("Assets/Game/Code.cs"), &duplicate, &model), None);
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

        let scene = root.join("Assets/Scenes/Main.unity");
        std::fs::create_dir_all(scene.parent().unwrap()).unwrap();
        std::fs::write(&scene, "").unwrap();
        let text = format!("  m_Script: {{fileID: 11500000, guid: {GUID}, type: 3}}");
        let offset = text.find("guid:").unwrap() + 6;
        let location = guid_navigation(root.to_path_buf(), &scene, &text, offset).await.unwrap();
        assert_eq!(location.path, asset);
    }

    #[test]
    fn resolves_a_guid_to_an_asset_in_a_downloaded_package() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let asset = root.join("Library/PackageCache/com.example.tools@1.2.3/Runtime/Tool.cs");
        std::fs::create_dir_all(asset.parent().unwrap()).unwrap();
        std::fs::write(&asset, "").unwrap();
        std::fs::write(asset.with_extension("cs.meta"), format!("fileFormatVersion: 2\nguid: {GUID}\n")).unwrap();

        // The rest of Library is generated state, not a GUID search root.
        let other = root.join("Library/Other/Other.cs");
        std::fs::create_dir_all(other.parent().unwrap()).unwrap();
        std::fs::write(&other, "").unwrap();
        let other_guid = "ffffffffffffffffffffffffffffffff";
        std::fs::write(other.with_extension("cs.meta"), format!("fileFormatVersion: 2\nguid: {other_guid}\n")).unwrap();

        assert_eq!(asset_for_guid(root, GUID), Some(asset));
        assert_eq!(asset_for_guid(root, other_guid), None);
    }

    #[tokio::test]
    async fn ignores_files_that_are_not_unity_files() {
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
