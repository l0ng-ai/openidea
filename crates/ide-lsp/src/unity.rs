//! Unity YAML and `.asmdef` / `.asmref` GUID references.
//!
//! The language server validates the file, but it cannot resolve Unity's
//! `guid:` / `GUID:` reference strings. A GUID is the name of the `.meta` file
//! next to the referenced asset, so a go-to-definition request on one is
//! answered by finding the `.meta` with that GUID under `Assets`, `Packages`
//! or `Library/PackageCache`.

use ide_core::{CancellationToken, Location, Range};
use ide_vfs::ExcludeMatcher;
use parking_lot::Mutex;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const SEARCH_ROOTS: [&str; 3] = ["Assets", "Packages", "Library/PackageCache"];
const META_LIMIT: u64 = 256 * 1024;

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

fn is_meta(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()) == Some("meta")
}

/// The search-root priority of `path`, or `None` outside the three GUID search roots.
fn search_rank(root: &Path, path: &Path) -> Option<u8> {
    let rel = path.strip_prefix(root).ok()?;
    let mut components = rel.components();
    let first = components.next()?.as_os_str();
    if first == "Assets" {
        Some(0)
    } else if first == "Packages" {
        Some(1)
    } else if first == "Library" && components.next().is_some_and(|part| part.as_os_str() == "PackageCache") {
        Some(2)
    } else {
        None
    }
}

fn read_meta_guid(path: &Path) -> Option<String> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let mut text = String::new();
    std::fs::File::open(path).ok()?.take(META_LIMIT + 1).read_to_string(&mut text).ok()?;
    if text.len() as u64 > META_LIMIT {
        return None;
    }
    ide_unity::model::parse_meta_guid(&text)
}

#[derive(Default)]
struct GuidEntries {
    /// Asset path (the `.meta` path without its extension) -> (lowercase GUID, search root rank).
    by_asset: BTreeMap<PathBuf, (String, u8)>,
    /// GUID -> (search root rank, asset path) candidates; the first is the deterministic answer.
    by_guid: HashMap<String, BTreeSet<(u8, PathBuf)>>,
}

impl GuidEntries {
    fn insert(&mut self, asset: PathBuf, guid: String, rank: u8) {
        self.remove_asset(&asset);
        let guid = guid.to_ascii_lowercase();
        self.by_guid.entry(guid.clone()).or_default().insert((rank, asset.clone()));
        self.by_asset.insert(asset, (guid, rank));
    }

    fn remove_asset(&mut self, asset: &Path) {
        let Some((guid, rank)) = self.by_asset.remove(asset) else { return };
        if let Some(candidates) = self.by_guid.get_mut(&guid) {
            candidates.remove(&(rank, asset.to_path_buf()));
            if candidates.is_empty() {
                self.by_guid.remove(&guid);
            }
        }
    }

    fn remove_under(&mut self, prefix: &Path) {
        let assets: Vec<PathBuf> = self.by_asset.keys().filter(|asset| asset.starts_with(prefix)).cloned().collect();
        for asset in assets {
            self.remove_asset(&asset);
        }
    }

    fn lookup(&self, guid: &str) -> Option<PathBuf> {
        self.by_guid.get(&guid.to_ascii_lowercase())?.first().map(|(_, asset)| asset.clone())
    }

    fn upsert_meta(&mut self, root: &Path, excludes: &ExcludeMatcher, meta: &Path) {
        if !is_meta(meta) {
            return;
        }
        let asset = meta.with_extension("");
        self.remove_asset(&asset);
        let Some(rank) = search_rank(root, meta) else { return };
        let rel = meta.strip_prefix(root).unwrap_or(meta);
        if excludes.is_excluded(rel) {
            return;
        }
        let Some(guid) = read_meta_guid(meta) else { return };
        self.insert(asset, guid, rank);
    }

    fn move_path(&mut self, root: &Path, excludes: &ExcludeMatcher, from: &Path, to: &Path) {
        if is_meta(from) {
            self.remove_asset(&from.with_extension(""));
        } else {
            let assets: Vec<PathBuf> =
                self.by_asset.keys().filter(|asset| *asset == from || asset.starts_with(from)).cloned().collect();
            for old in assets {
                let Some((guid, _)) = self.by_asset.get(&old).cloned() else { continue };
                self.remove_asset(&old);
                let Ok(rest) = old.strip_prefix(from) else { continue };
                let new_asset = if rest.as_os_str().is_empty() { to.to_path_buf() } else { to.join(rest) };
                let Some(new_rank) = search_rank(root, &new_asset) else { continue };
                let rel = new_asset.strip_prefix(root).unwrap_or(&new_asset);
                if excludes.is_excluded(rel) {
                    continue;
                }
                self.insert(new_asset, guid, new_rank);
            }
        }
        if is_meta(to) {
            self.upsert_meta(root, excludes, to);
        }
    }
}

/// A lazy per-project GUID-to-asset index for Unity go-to-definition.
///
/// The first lookup scans `Assets`, `Packages` and `Library/PackageCache`; later lookups answer
/// from the index until watcher events update it or it is invalidated. Duplicate GUIDs resolve
/// by search-root priority (`Assets`, `Packages`, `Library/PackageCache`) and then by asset path.
#[derive(Default)]
pub(crate) struct GuidIndex {
    root: Option<PathBuf>,
    excludes: Vec<String>,
    entries: Option<GuidEntries>,
}

impl GuidIndex {
    pub(crate) fn lookup(
        &mut self,
        root: &Path,
        excludes: &[String],
        guid: &str,
        cancel: &CancellationToken,
    ) -> Option<PathBuf> {
        let current = self.entries.is_some() && self.root.as_deref() == Some(root) && self.excludes == excludes;
        if !current {
            self.entries = None;
            let entries = self.scan(root, excludes, cancel)?;
            self.root = Some(root.to_path_buf());
            self.excludes = excludes.to_vec();
            self.entries = Some(entries);
        }
        self.entries.as_ref()?.lookup(guid)
    }

    fn scan(&self, root: &Path, excludes: &[String], cancel: &CancellationToken) -> Option<GuidEntries> {
        let mut entries = GuidEntries::default();
        let matcher = ExcludeMatcher::new(excludes);
        if cancel.is_cancelled() {
            return None;
        }
        for (rank, folder) in SEARCH_ROOTS.iter().enumerate() {
            let dir = root.join(folder);
            if !dir.is_dir() {
                continue;
            }
            let root = root.to_path_buf();
            let matcher = matcher.clone();
            let mut walk = ignore::WalkBuilder::new(&dir);
            walk.hidden(false)
                .ignore(false)
                .git_ignore(false)
                .git_global(false)
                .git_exclude(false)
                .parents(false)
                .filter_entry(move |entry| {
                    if entry.depth() == 0 {
                        return true;
                    }
                    let rel = entry.path().strip_prefix(&root).unwrap_or(entry.path());
                    !matcher.is_excluded(rel)
                });
            for entry in walk.build().flatten() {
                if cancel.is_cancelled() {
                    return None;
                }
                let path = entry.path();
                if !is_meta(path) {
                    continue;
                }
                let Some(guid) = read_meta_guid(path) else { continue };
                entries.insert(path.with_extension(""), guid, rank as u8);
            }
        }
        Some(entries)
    }

    /// Applies watcher changes to a built index. Unbuilt or differently rooted indexes stay lazy.
    pub(crate) fn files_changed(
        &mut self,
        root: &Path,
        created: &[PathBuf],
        modified: &[PathBuf],
        removed: &[PathBuf],
        excluded_dirs: &[PathBuf],
    ) {
        if self.entries.is_none() || self.root.as_deref() != Some(root) {
            return;
        }
        if excluded_dirs.iter().any(|path| search_rank(root, path).is_some()) {
            self.entries = None;
            return;
        }
        let matcher = ExcludeMatcher::new(&self.excludes);
        let Some(entries) = self.entries.as_mut() else { return };
        for path in removed {
            if search_rank(root, path).is_none() && *path != root.join("Library") {
                continue;
            }
            if is_meta(path) {
                entries.remove_asset(&path.with_extension(""));
            }
            entries.remove_asset(path);
            entries.remove_under(path);
        }
        for path in created.iter().chain(modified) {
            entries.upsert_meta(root, &matcher, path);
        }
    }

    /// Applies renames to a built index.
    pub(crate) fn files_moved(&mut self, root: &Path, moves: &[(PathBuf, PathBuf)]) {
        if self.entries.is_none() || self.root.as_deref() != Some(root) {
            return;
        }
        let matcher = ExcludeMatcher::new(&self.excludes);
        let Some(entries) = self.entries.as_mut() else { return };
        for (from, to) in moves {
            if search_rank(root, from).is_none() && search_rank(root, to).is_none() {
                continue;
            }
            entries.move_path(root, &matcher, from, to);
        }
    }

    pub(crate) fn invalidate(&mut self) {
        self.entries = None;
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.as_ref().map_or(0, |entries| entries.by_asset.len())
    }

    #[cfg(test)]
    pub(crate) fn estimated_bytes(&self) -> usize {
        let Some(entries) = &self.entries else { return 0 };
        let assets = entries.by_asset.len();
        let payload: usize = entries.by_asset.iter().map(|(path, (guid, _))| path.as_os_str().len() + guid.len()).sum();
        let overhead = assets
            * (std::mem::size_of::<PathBuf>()
                + std::mem::size_of::<(String, u8)>()
                + std::mem::size_of::<(u8, PathBuf)>()
                + 48);
        let root = self.root.as_ref().map_or(0, |path| path.as_os_str().len());
        let excludes: usize = self.excludes.iter().map(|pattern| pattern.len() + 24).sum();
        payload + overhead + root + excludes
    }
}

/// The asset whose `.meta` file carries `guid`, in `Assets`, `Packages` or
/// `Library/PackageCache` (downloaded packages). The rest of `Library` is
/// generated state and is not searched.
#[cfg(test)]
fn scanned_asset_for_guid(root: &Path, guid: &str) -> Option<PathBuf> {
    for folder in SEARCH_ROOTS {
        let dir = root.join(folder);
        if !dir.is_dir() {
            continue;
        }

        let mut walk = ignore::WalkBuilder::new(&dir);
        walk.hidden(false).ignore(false).git_ignore(false).git_global(false).git_exclude(false).parents(false);
        for entry in walk.build().flatten() {
            let path = entry.path();
            if !is_meta(path) {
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
pub(crate) async fn guid_navigation(
    root: PathBuf,
    index: Arc<Mutex<GuidIndex>>,
    excludes: Vec<String>,
    path: &Path,
    text: &str,
    offset: usize,
    cancel: CancellationToken,
) -> Option<Location> {
    if !is_unity_file(path) {
        return None;
    }

    let guid = guid_at(text, offset)?.to_owned();
    let asset = tokio::task::spawn_blocking(move || index.lock().lookup(&root, &excludes, &guid, &cancel))
        .await
        .ok()
        .flatten()?;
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
    use ide_core::CancellationToken;

    const GUID: &str = "0123456789abcdef0123456789abcdef";
    const OTHER: &str = "ffffffffffffffffffffffffffffffff";
    const THIRD: &str = "11111111111111111111111111111111";
    const FOURTH: &str = "22222222222222222222222222222222";
    const FIFTH: &str = "33333333333333333333333333333333";
    const SIXTH: &str = "44444444444444444444444444444444";

    fn meta_path(asset: &Path) -> PathBuf {
        let mut name = asset.as_os_str().to_os_string();
        name.push(".meta");
        PathBuf::from(name)
    }

    fn write_asset(root: &Path, relative: &str, guid: &str) -> (PathBuf, PathBuf) {
        let asset = root.join(relative);
        std::fs::create_dir_all(asset.parent().unwrap()).unwrap();
        std::fs::write(&asset, "").unwrap();
        let meta = meta_path(&asset);
        std::fs::write(&meta, format!("fileFormatVersion: 2\nguid: {guid}\n")).unwrap();
        (asset, meta)
    }

    fn lookup(index: &mut GuidIndex, root: &Path, excludes: &[String], guid: &str) -> Option<PathBuf> {
        index.lookup(root, excludes, guid, &CancellationToken::new())
    }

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

        let mut index = GuidIndex::default();
        assert_eq!(lookup(&mut index, root, &[], GUID), Some(asset.clone()));
        assert_eq!(scanned_asset_for_guid(root, GUID), Some(asset.clone()));
        assert_eq!(lookup(&mut index, root, &[], "ffffffffffffffffffffffffffffffff"), None);

        let text = format!(r#"{{"references": ["GUID:{GUID}"]}}"#);
        let offset = text.find("GUID:").unwrap() + 5;
        let index = Arc::new(Mutex::new(index));
        let location = guid_navigation(
            root.to_path_buf(),
            index.clone(),
            Vec::new(),
            &asset,
            &text,
            offset,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(location.path, asset);

        let scene = root.join("Assets/Scenes/Main.unity");
        std::fs::create_dir_all(scene.parent().unwrap()).unwrap();
        std::fs::write(&scene, "").unwrap();
        let text = format!("  m_Script: {{fileID: 11500000, guid: {GUID}, type: 3}}");
        let offset = text.find("guid:").unwrap() + 6;
        let location =
            guid_navigation(root.to_path_buf(), index, Vec::new(), &scene, &text, offset, CancellationToken::new())
                .await
                .unwrap();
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

        let mut index = GuidIndex::default();
        assert_eq!(lookup(&mut index, root, &[], GUID), Some(asset));
        assert_eq!(lookup(&mut index, root, &[], other_guid), None);
    }

    #[tokio::test]
    async fn ignores_files_that_are_not_unity_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let path = root.join("Assets/ProjectSettings.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "").unwrap();
        let index = Arc::new(parking_lot::Mutex::new(GuidIndex::default()));
        assert!(
            guid_navigation(
                root.to_path_buf(),
                index.clone(),
                Vec::new(),
                &path,
                r#"GUID:0123456789abcdef0123456789abcdef"#,
                7,
                CancellationToken::new(),
            )
            .await
            .is_none()
        );
    }

    #[test]
    fn index_matches_scan_for_all_search_roots_and_duplicate_order() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let (game, game_meta) = write_asset(root, "Assets/Core/Game.cs", GUID);
        let (tool, _) = write_asset(root, "Packages/Embedded/Tool.cs", OTHER);
        let (cached, _) = write_asset(root, "Library/PackageCache/com.example.tools@1.0.0/Cached.cs", THIRD);
        write_asset(root, "Library/Other/Ignored.cs", FOURTH);
        let (dup_a, _) = write_asset(root, "Assets/A/Dup.cs", FIFTH);
        write_asset(root, "Assets/Z/Dup.cs", FIFTH);
        write_asset(root, "Library/PackageCache/com.example.tools@1.0.0/Dup.cs", SIXTH);
        let (dup_package, _) = write_asset(root, "Packages/Embedded/Dup.cs", SIXTH);

        let mut index = GuidIndex::default();
        for (guid, expected) in [(GUID, &game), (OTHER, &tool), (THIRD, &cached)] {
            assert_eq!(scanned_asset_for_guid(root, guid), Some(expected.clone()));
            assert_eq!(lookup(&mut index, root, &[], guid), Some(expected.clone()));
        }
        assert_eq!(scanned_asset_for_guid(root, FOURTH), None);
        assert_eq!(lookup(&mut index, root, &[], FOURTH), None);
        assert_eq!(lookup(&mut index, root, &[], FIFTH), Some(dup_a));
        assert_eq!(lookup(&mut index, root, &[], SIXTH), Some(dup_package));

        // Repeat lookups do not walk the disk: the cache still answers after the meta is gone.
        std::fs::remove_file(&game_meta).unwrap();
        assert_eq!(lookup(&mut index, root, &[], GUID), Some(game));
        index.invalidate();
        assert_eq!(lookup(&mut index, root, &[], GUID), None);
    }

    #[test]
    fn index_updates_incrementally_for_created_modified_removed_and_moved_meta_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let (game, game_meta) = write_asset(root, "Assets/Core/Game.cs", GUID);
        let (moved, moved_meta) = write_asset(root, "Assets/Move/From.cs", OTHER);
        let mut index = GuidIndex::default();
        assert_eq!(lookup(&mut index, root, &[], GUID), Some(game.clone()));

        let (added, added_meta) = write_asset(root, "Assets/New/Added.cs", THIRD);
        index.files_changed(root, std::slice::from_ref(&added_meta), &[], &[], &[]);
        assert_eq!(lookup(&mut index, root, &[], THIRD), Some(added.clone()));

        std::fs::write(&added_meta, format!("fileFormatVersion: 2\nguid: {FOURTH}\n")).unwrap();
        index.files_changed(root, &[], std::slice::from_ref(&added_meta), &[], &[]);
        assert_eq!(lookup(&mut index, root, &[], THIRD), None);
        assert_eq!(lookup(&mut index, root, &[], FOURTH), Some(added));

        std::fs::remove_file(&game_meta).unwrap();
        index.files_changed(root, &[], &[], &[game_meta], &[]);
        assert_eq!(lookup(&mut index, root, &[], GUID), None);

        let destination = root.join("Assets/Dest/To.cs");
        std::fs::create_dir_all(destination.parent().unwrap()).unwrap();
        let destination_meta = meta_path(&destination);
        std::fs::rename(&moved_meta, &destination_meta).unwrap();
        index.files_moved(root, &[(moved, destination.clone())]);
        assert_eq!(lookup(&mut index, root, &[], OTHER), Some(destination));
    }

    #[test]
    fn index_moves_meta_files_and_directory_prefixes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let (asset, meta) = write_asset(root, "Assets/Dir/Script.cs", GUID);
        let (folder_asset, _) = write_asset(root, "Assets/Folder/Sub/Other.cs", OTHER);
        let mut index = GuidIndex::default();
        assert_eq!(lookup(&mut index, root, &[], GUID), Some(asset.clone()));
        assert_eq!(lookup(&mut index, root, &[], OTHER), Some(folder_asset.clone()));

        let moved_asset = root.join("Assets/Renamed/Script.cs");
        std::fs::create_dir_all(moved_asset.parent().unwrap()).unwrap();
        let moved_meta = meta_path(&moved_asset);
        std::fs::rename(&meta, &moved_meta).unwrap();
        index.files_moved(root, &[(meta, moved_meta)]);
        assert_eq!(lookup(&mut index, root, &[], GUID), Some(moved_asset));

        let old_dir = root.join("Assets/Folder");
        let new_dir = root.join("Assets/MovedFolder");
        std::fs::rename(&old_dir, &new_dir).unwrap();
        index.files_moved(root, &[(old_dir, new_dir.clone())]);
        assert_eq!(lookup(&mut index, root, &[], OTHER), Some(new_dir.join("Sub/Other.cs")));
    }

    #[test]
    fn index_honors_exclusions_cancellation_and_excluded_dirs() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let (keep, _) = write_asset(root, "Assets/Keep/Keep.cs", GUID);
        let (skip, skip_meta) = write_asset(root, "Assets/Skip/Skip.cs", OTHER);
        let mut index = GuidIndex::default();
        let excludes = vec!["/Assets/Skip".to_owned()];
        assert_eq!(lookup(&mut index, root, &excludes, GUID), Some(keep.clone()));
        assert_eq!(lookup(&mut index, root, &excludes, OTHER), None);

        let mut fresh = GuidIndex::default();
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert_eq!(fresh.lookup(root, &[], OTHER, &cancelled), None);
        assert_eq!(fresh.lookup(root, &[], OTHER, &CancellationToken::new()), Some(skip));

        let mut unbuilt = GuidIndex::default();
        unbuilt.files_changed(root, std::slice::from_ref(&skip_meta), &[], &[], &[]);
        std::fs::remove_file(&skip_meta).unwrap();
        assert_eq!(lookup(&mut unbuilt, root, &[], OTHER), None);

        let mut index = GuidIndex::default();
        assert_eq!(lookup(&mut index, root, &[], GUID), Some(keep));
        assert_eq!(lookup(&mut index, root, &[], OTHER), None);
        std::fs::remove_file(root.join("Assets/Keep/Keep.cs.meta")).unwrap();
        index.files_changed(root, &[], &[], &[], &[root.join("Assets")]);
        assert_eq!(lookup(&mut index, root, &[], GUID), None);
    }

    #[test]
    #[ignore = "prints GUID lookup timings and index memory; run with --ignored --nocapture"]
    fn guid_index_benchmark() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let count = 1000;
        for i in 0..count {
            let guid = format!("{i:032x}");
            write_asset(root, &format!("Assets/Generated/File{i}.cs"), &guid);
        }
        let first = std::time::Instant::now();
        let mut index = GuidIndex::default();
        assert!(lookup(&mut index, root, &[], &format!("{:032x}", count - 1)).is_some());
        let build = first.elapsed();
        let warm = std::time::Instant::now();
        for i in 0..count {
            assert!(lookup(&mut index, root, &[], &format!("{i:032x}")).is_some());
        }
        let warm = warm.elapsed() / count;
        let scan = std::time::Instant::now();
        let mut found = 0;
        for i in 0..100 {
            found += usize::from(scanned_asset_for_guid(root, &format!("{i:032x}")).is_some());
        }
        assert_eq!(found, 100);
        let scan = scan.elapsed() / 100;
        println!(
            "entries={} first_build={build:?} indexed_lookup={warm:?} scan_lookup={scan:?} index_memory={} bytes",
            index.len(),
            index.estimated_bytes()
        );
    }
}
