use super::*;
use crate::{Documents, FileMove, FileMoves, LocalHistory, ProjectRoots, RootKind, file_ops, roots};
use ide_core::{FileEdit, IdeError, LanguageId, WorkspaceEdit};
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc};

const SCRIPT: &str = "fc991dd7-0033-4b80-9d41-c8a86a702e59";
const IMAGE: &str = "9171bc30-1e87-4af2-a9cd-81c279b055f1";
const GROUP: &str = "abd03318-ea5c-4066-bae1-1588b2beccc6";
const SUB: &str = "f6617ede-6124-4d3c-be83-cbf35fccea23";
const OTHER: &str = "6d3bdbdf-f7f1-4235-b174-ba30b3ee15c5";

fn write(path: &Path, contents: impl AsRef<[u8]>) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, contents).unwrap();
}

fn creator(root: &Path) {
    fs::create_dir_all(root.join("assets")).unwrap();
    write(&root.join("package.json"), r#"{"creator":{"version":"3.8.8"}}"#);
    write(&root.join("tsconfig.json"), r#"{"extends":"./temp/tsconfig.cocos.json"}"#);
}

fn project() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    creator(dir.path());
    dir
}

fn meta(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(&config().meta_suffix);
    name.into()
}

fn asset(root: &Path, name: &str, id: &str, body: impl AsRef<[u8]>) -> PathBuf {
    let path = root.join("assets").join(name);
    write(&path, body);
    write(&meta(&path), json!({"uuid":id, "subMetas":{}, "userData":{}}).to_string());
    path
}

fn read(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn documents() -> Documents {
    Documents::new(Arc::new(|_| {}), Box::new(|_: &Path, _: Option<&str>| LanguageId::new("plaintext")))
}

#[test]
fn copying_an_open_script_preserves_its_bytes_and_duplicates_its_metadata() {
    let tmp = project();
    let src = asset(tmp.path(), "Player.ts", SCRIPT, "export class Player {\r\n}\n");
    let dst = src.with_file_name("PlayerCopy.ts");
    let docs = documents();
    let doc = docs.open(&src).unwrap();
    assert!(docs.copy_as(doc.id, &dst).unwrap());
    assert_eq!(fs::read(&dst).unwrap(), fs::read(&src).unwrap());
    let copied = read(&meta(&dst));
    assert!(uuid::Uuid::try_parse(copied["uuid"].as_str().unwrap()).is_ok());
    assert_ne!(copied["uuid"], SCRIPT);
    assert_eq!(read(&meta(&src))["uuid"], SCRIPT);
    assert!(!docs.is_dirty(doc.id).unwrap());
}

#[test]
fn copying_an_unsaved_prefab_remaps_its_buffer_without_saving_the_original() {
    use ide_core::{ChangeSet, TextChange};

    let tmp = project();
    let src = asset(tmp.path(), "Item.prefab", GROUP, "{}");
    let dst = src.with_file_name("ItemCopy.prefab");
    let docs = documents();
    let doc = docs.open(&src).unwrap();
    let text = json!({"self":{"__uuid__":GROUP},"name":"unsaved"}).to_string();
    let edit = ChangeSet { changes: vec![TextChange { from: 0, to: 2, insert: text.clone() }] };
    docs.edit(doc.id, doc.version, edit).unwrap();
    assert!(docs.copy_as(doc.id, &dst).unwrap());
    let metadata = read(&meta(&dst));
    let new_id = metadata["uuid"].as_str().unwrap();
    assert_ne!(new_id, GROUP);
    assert_eq!(read(&dst), json!({"self":{"__uuid__":new_id},"name":"unsaved"}));
    assert_eq!(docs.snapshot(doc.id).unwrap().text, text);
    assert!(docs.is_dirty(doc.id).unwrap());
    assert_eq!(read(&src), json!({}));
    assert_eq!(read(&meta(&src))["uuid"], GROUP);
}

#[test]
fn open_document_copy_never_publishes_a_partial_asset_or_overwrites_metadata() {
    let tmp = project();
    let src = asset(tmp.path(), "Item.ts", SCRIPT, "source");
    let dst = src.with_file_name("Copy.ts");
    let docs = documents();
    let doc = docs.open(&src).unwrap();
    write(&meta(&dst), "unrelated");
    assert!(docs.copy_as(doc.id, &dst).is_err());
    assert!(!dst.exists());
    assert_eq!(fs::read_to_string(meta(&dst)).unwrap(), "unrelated");

    let held = docs.open(&meta(&dst)).unwrap();
    fs::remove_file(meta(&dst)).unwrap();
    assert!(docs.copy_as(doc.id, &dst).is_err());
    assert!(!dst.exists() && !meta(&dst).exists());
    docs.close(held.id);

    write(&meta(&src), "invalid metadata");
    assert!(docs.copy_as(doc.id, &dst).is_err());
    assert!(!dst.exists() && !meta(&dst).exists());
    assert_eq!(fs::read_to_string(&src).unwrap(), "source");
    assert_eq!(fs::read_to_string(meta(&src)).unwrap(), "invalid metadata");
    assert_eq!(fs::read_dir(tmp.path().join(&config().staging_directory)).unwrap().count(), 0);
}

#[test]
fn copying_open_files_preserves_plain_and_unity_behavior_and_rejects_engine_transfers() {
    let tmp = project();
    let cocos = tmp.path().join("assets/Other.cs");
    let docs = documents();
    for unity in [false, true] {
        let other = tempfile::tempdir().unwrap();
        if unity {
            write(&other.path().join(crate::unity::VERSION_FILE), "m_EditorVersion: 6000.0.1f1");
        }
        let src = other.path().join("Assets/Example.cs");
        write(&src, "class Example {}");
        write(&meta(&src), "guid: 11111111111111111111111111111111\n");
        let dst = src.with_file_name("Other.cs");
        let doc = docs.open(&src).unwrap();
        assert!(docs.copy_as(doc.id, &dst).unwrap());
        assert_eq!(fs::read(&dst).unwrap(), fs::read(&src).unwrap());
        assert!(!meta(&dst).exists());
        if unity {
            assert!(docs.copy_as(doc.id, &cocos).is_err());
            assert!(!cocos.exists() && !meta(&cocos).exists());
        }
        docs.close(doc.id);
    }
}

#[test]
fn detects_creator_project_info_without_matching_web_projects() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let script = asset(root, "web.ts", SCRIPT, "test");
    write(&root.join("package.json"), r#"{"name":"app"}"#);
    write(&root.join("tsconfig.json"), "{}");
    write(&root.join("extensions/sample/package.json"), "{}");
    assert!(!is_project(root));
    let copy = script.with_file_name("clone.ts");
    file_ops::copy(&script, &copy).unwrap();
    assert!(!meta(&copy).exists());
    file_ops::rename(&script, &script.with_file_name("renamed.ts")).unwrap();
    assert!(meta(&script).exists());
    write(&root.join("tsconfig.json"), r#"{"extends":"./temp/tsconfig.cocos.json"}"#);
    assert!(detect(root).is_none());
    write(&root.join("temp/tsconfig.cocos.json"), "{}");
    assert!(detect(root).is_none());
    creator(root);
    let info = detect(root).unwrap();
    assert_eq!(
        serde_json::to_value(&info).unwrap(),
        json!({
            "editorVersion": "3.8.8",
            "assetRoot": "assets",
            "metaSuffix": ".meta",
            "generatedDirs": &config().generated_dirs,
            "hasTypes": true,
        })
    );
    write(&root.join("package.json"), r#"{"creator":{"version":"2.4.11"}}"#);
    assert!(!is_project(root));
}

#[test]
fn requires_a_supported_creator_version_in_the_root_manifest() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let package = root.join("package.json");
    write(&package, r#"{"creator":{"version":"3.8.0"}}"#);
    assert!(!is_project(root));
    fs::create_dir(root.join("assets")).unwrap();
    let info = detect(root).unwrap();
    assert_eq!(info.editor_version.as_deref(), Some("3.8.0"));
    assert!(!info.has_types);
    fs::remove_file(&package).unwrap();

    // Even all generated evidence together cannot replace the root manifest.
    let script = asset(root, "Code.ts", SCRIPT, "");
    write(&meta(&script), json!({"ver":"4.0.24","importer":"typescript","uuid":SCRIPT,"subMetas":{}}).to_string());
    write(&root.join("tsconfig.json"), r#"{"extends":"./temp/tsconfig.cocos.json"}"#);
    write(&root.join("temp/tsconfig.cocos.json"), "{}");
    write(&root.join("extensions/sample/package.json"), r#"{"creator":{"version":"3.8.8"}}"#);
    assert!(detect(root).is_none());
    for invalid in [
        "{",
        "{}",
        r#"{"name":"web","version":"3.8.8"}"#,
        r#"{"creator":"3.8.8"}"#,
        r#"{"creator":{}}"#,
        r#"{"creator":{"version":388}}"#,
        r#"{"creator":{"version":"3.7.9"}}"#,
        r#"{"creator":{"version":"3.8"}}"#,
        r#"{"creator":{"version":" 3.8.8"}}"#,
        r#"{"creator":{"version":"3.8.8-beta"}}"#,
        r#"{"creator":{"version":"3.8.8+local"}}"#,
    ] {
        write(&package, invalid);
        assert!(detect(root).is_none(), "{invalid}");
        assert!(!assets::is_cocos_asset(&script));
        assert!(!roots::detect(root).iter().any(|f| f.path == "profiles"));
    }
    write(&package, "\u{feff}{\"creator\":{\"version\":\"3.10.12\"}}");
    assert_eq!(detect(root).unwrap().editor_version.as_deref(), Some("3.10.12"));
}

#[test]
fn unity_marker_wins_over_creator_version_generated_types_and_nested_projects() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    fs::create_dir(root.join("Assets")).unwrap();
    write(&root.join(crate::unity::VERSION_FILE), "m_EditorVersion: 6000.0.1f1");
    creator(root);
    write(&root.join("temp/tsconfig.cocos.json"), "{}");
    let nested = root.join("Assets/Example");
    creator(&nested);
    assert!(crate::unity::is_project(root));
    assert!(!is_project(root));
    assert!(detect(root).is_none() && detect(&nested).is_none());
    let folders = roots::detect(root);
    assert!(folders.iter().any(|f| f.path == "Assets" && f.kind == RootKind::Source));
    assert!(!folders.iter().any(|f| f.path == "assets" || f.path == "profiles"));
    let script = root.join("Assets/Example/assets/Script.cs");
    write(&script, "class Script {}");
    write(&meta(&script), "guid: 11111111111111111111111111111111\n");
    let copy = script.with_file_name("Other.cs");
    file_ops::copy(&script, &copy).unwrap();
    assert!(fs::read_to_string(meta(&copy)).unwrap().starts_with("guid: "));
    assert_ne!(fs::read(meta(&script)).unwrap(), fs::read(meta(&copy)).unwrap());
    #[cfg(windows)]
    {
        let alias = root.join("aSSeTs/Example/assets/Script.cs");
        assert!(crate::unity::assets::project_root(&alias).is_some());
        assert!(!assets::is_cocos_asset(&alias));
        assert!(!is_project(&root.join("aSSeTs/Example")));
    }
}

#[test]
fn incomplete_unity_projects_veto_creator_only_with_distinguishing_markers() {
    let tmp = project();
    let root = tmp.path();
    let project_settings = root.join("ProjectSettings");
    let manifest = root.join("Packages/manifest.json");
    let nested = root.join("assets/Sample");
    creator(&nested);
    write(&manifest, "{}");
    assert!(is_project(root));
    fs::create_dir(&project_settings).unwrap();
    assert!(!is_project(root) && !is_project(&nested));
    assert!(!assets::is_cocos_asset(&nested.join("assets")));
    fs::remove_file(&manifest).unwrap();
    assert!(is_project(root));
    let settings = project_settings.join("ProjectSettings.asset");
    write(&settings, "%YAML 1.1");
    assert!(detect(root).is_none() && detect(&nested).is_none());
    assert!(!assets::is_cocos_asset(&root.join("assets/Script.ts")));
    assert!(roots::affects_roots(Path::new("ProjectSettings/ProjectSettings.asset")));
    assert!(roots::affects_roots(Path::new("Packages/manifest.json")));
    assert!(config().unity_markers.iter().any(|marker| marker == crate::unity::VERSION_FILE));
    let detected = roots::detect(root);
    assert!(!detected.iter().any(|item| item.path == "profiles" || item.path == "assets/Sample/profiles"));
}

#[test]
fn cache_roots_are_project_relative_and_do_not_hide_extension_sources() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("game");
    creator(&root);
    for path in ["library/Cache", "assets/Module", "extensions/Tool"] {
        write(&root.join(path).join("package.json"), "{}");
        write(&root.join(path).join("src/code.ts"), "");
    }
    let folders = roots::detect(tmp.path());
    assert!(folders.iter().any(|f| f.path == "game/assets" && f.kind == RootKind::Source));
    assert!(folders.iter().any(|f| f.path == "game/extensions/Tool/src"));
    assert!(!folders.iter().any(|f| f.path.starts_with("game/assets/") || f.path.starts_with("game/library/")));
    let globs = ProjectRoots::compute(folders, &Default::default()).excluded_globs();
    for dir in &config().generated_dirs {
        assert!(globs.contains(&format!("/game/{dir}")));
        assert!(!globs.contains(&format!("/{dir}")));
    }
    for marker in ["assets", "package.json"] {
        assert!(roots::affects_roots(Path::new(marker)));
    }
}

#[test]
fn roots_independent_metadata_and_orphan_targets_are_protected() {
    let tmp = project();
    let root = tmp.path();
    let src = asset(root, "Example.ts", SCRIPT, "code");
    let to = src.with_file_name("Clone.ts");
    write(&meta(&to), "orphan");
    write(&root.join("assets.meta"), "root");
    for path in [root.join("assets"), root.join("assets.meta"), meta(&src), meta(&to)] {
        assert!(file_ops::rename(&path, &root.join("moved")).is_err());
        assert!(file_ops::copy(&path, &root.join("clone")).is_err());
        assert!(file_ops::delete_permanently(&path).is_err());
        assert!(path.exists());
    }
    assert!(file_ops::copy(&src, &to).is_err());
    assert!(file_ops::rename(&src, &to).is_err());
    for forbidden in [meta(&src), to.clone(), meta(&to)] {
        assert!(file_ops::validate_create(&forbidden).is_err());
        assert!(
            documents()
                .apply_workspace_edit(&WorkspaceEdit {
                    files: vec![FileEdit::Create { path: forbidden.into(), overwrite: true }],
                    ..Default::default()
                })
                .is_err()
        );
    }
    assert!(file_ops::validate_create(&root.join("assets/New.ts")).is_ok());
    assert!(file_ops::validate_merge(&src, &to).is_err());
    assert!(file_ops::validate_merge(&root.join("docs"), &root.join("docs-copy")).is_ok());
    assert!(file_ops::rename(&src, &src.with_file_name("disguised.meta")).is_err());
    assert!(src.exists() && !to.exists());
    assert_eq!(fs::read_to_string(meta(&to)).unwrap(), "orphan");
    assert_eq!(read(&meta(&src))["uuid"], SCRIPT);
}

#[test]
fn refactoring_undo_keeps_ids_and_retries_on_conflict() {
    let tmp = project();
    let src = asset(tmp.path(), "Example.ts", SCRIPT, "code");
    let to = tmp.path().join("assets/new/Name.ts");
    let docs = documents();
    let stack = FileMoves::new();
    let moves = [
        FileMove { from: src.clone().into(), to: to.clone().into() },
        FileMove { from: meta(&src).into(), to: meta(&to).into() },
    ];
    assert_eq!(file_ops::expand_moves(&moves).unwrap().len(), 2);
    let token = stack.perform(&docs, None, &moves, &WorkspaceEdit::default(), "Rename", &|_| Ok(())).unwrap();
    assert_eq!(read(&meta(&to))["uuid"], SCRIPT);
    assert!(!meta(&src).exists());
    write(&meta(&src), "conflict");
    assert!(stack.undo(&docs, token).is_err());
    assert!(stack.can_undo(token) && to.exists());
    fs::remove_file(meta(&src)).unwrap();
    assert_eq!(stack.undo(&docs, token).unwrap().moves.len(), 2);
    assert_eq!(read(&meta(&src))["uuid"], SCRIPT);
    assert!(src.exists() && !to.exists() && !meta(&to).exists());
}

#[test]
fn sequential_workspace_edits_follow_renamed_folders_and_restore_metadata() {
    let tmp = project();
    let src = asset(tmp.path(), "Group/A.ts", SCRIPT, "code");
    let old = src.parent().unwrap();
    let new = old.with_file_name("Moved");
    let dest = new.join("B.ts");
    write(&meta(old), json!({"uuid":GROUP}).to_string());
    let docs = documents();
    docs.apply_workspace_edit(&WorkspaceEdit {
        files: vec![
            FileEdit::Rename { from: old.into(), to: new.clone().into() },
            FileEdit::Rename { from: new.join("A.ts").into(), to: dest.clone().into() },
        ],
        ..Default::default()
    })
    .unwrap();
    assert_eq!(read(&meta(&dest))["uuid"], SCRIPT);
    assert_eq!(read(&meta(&new))["uuid"], GROUP);
    docs.apply_workspace_edit(&WorkspaceEdit {
        files: vec![FileEdit::Delete { path: dest.clone().into(), recursive: false }],
        ..Default::default()
    })
    .unwrap();
    assert!(!dest.exists() && !meta(&dest).exists());
    docs.undo_workspace_edit(2).unwrap();
    assert_eq!(read(&meta(&dest))["uuid"], SCRIPT);
    docs.undo_workspace_edit(1).unwrap();
    assert_eq!(read(&meta(&src))["uuid"], SCRIPT);
    assert_eq!(read(&meta(old))["uuid"], GROUP);
}

#[test]
fn failed_trash_rolls_back_and_local_history_restores_the_pair() {
    let tmp = project();
    let src = asset(tmp.path(), "Example.ts", SCRIPT, "code\r\n");
    let paths = file_ops::deletion_paths(&src).unwrap();
    assert_eq!(paths, [src.clone(), meta(&src)]);
    let error = assets::delete_with(&src, &|stage| {
        let manifest: Vec<PathBuf> =
            serde_json::from_slice(&fs::read(stage.join("restore-paths.json")).unwrap()).unwrap();
        assert_eq!(manifest, paths);
        assert!(stage.join("files/Example.ts").exists() && stage.join("files/Example.ts.meta").exists());
        Err(IdeError::internal("injected trash failure"))
    })
    .unwrap_err();
    assert!(error.message.contains("injected trash failure"));
    assert!(src.exists() && meta(&src).exists());
    let history = LocalHistory::open(&tmp.path().join(".history"), tmp.path()).unwrap();
    let undo = history.capture_deletion_undo(&paths, 10);
    file_ops::delete_permanently(&src).unwrap();
    assert!(!src.exists() && !meta(&src).exists());
    assert!(history.restore_deletion_undo(undo).is_empty());
    assert_eq!(fs::read_to_string(&src).unwrap(), "code\r\n");
    assert_eq!(read(&meta(&src))["uuid"], SCRIPT);
}

// Independently decode the serialized class or asset token to its 128-bit value.
fn expand(value: &str) -> String {
    let prefix = match value.len() {
        22 => 2,
        23 => 5,
        _ => panic!("unexpected compressed ID {value}"),
    };
    let mut id = u128::from_str_radix(&value[..prefix], 16).unwrap();
    for digit in value[prefix..].bytes() {
        let bits = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
            .iter()
            .position(|b| *b == digit)
            .unwrap();
        id = (id << 6) | bits as u128;
    }
    uuid::Uuid::from_u128(id).to_string()
}

#[test]
fn folder_copy_updates_internal_uuids_and_sub_assets_but_keeps_external_and_local_ids() {
    let tmp = project();
    let root = tmp.path();
    let folder = root.join("assets/Group");
    let to = root.join("assets/Copy");
    write(&meta(&folder), json!({"uuid":GROUP}).to_string());
    let script = asset(root, "Group/Code.ts", SCRIPT, format!(r#"const id = "{SCRIPT}";"#));
    let image = asset(root, "Group/Icon.png", IMAGE, [0, 255, 1, 2]);
    write(
        &meta(&image),
        json!({
            "uuid": IMAGE,
            "subMetas": {
                "6c48a": { "uuid": format!("{IMAGE}@6c48a"), "id":"6c48a",
                    "userData": { "imageUuidOrDatabaseUri": IMAGE } },
                "frame": { "uuid": SUB, "rawTextureUuid": IMAGE }
            },
            "userData": { "redirect": format!("{IMAGE}@6c48a"), "description": IMAGE, "uuid": SCRIPT }
        })
        .to_string(),
    );
    let data = json!([
        {
            "__type__": "fc9913XADNLgJ1ByKhqcC5Z",
            "asset": { "__uuid__": "fcmR3XADNLgJ1ByKhqcC5Z@a12" },
            "image": { "__uuid__": format!("{IMAGE}@6c48a") },
            "sub": { "__uuid__": SUB },
            "external": { "__uuid__": OTHER },
            "raw": { "__uuid__": SCRIPT.to_ascii_uppercase() },
            "short": { "__uuid__": SCRIPT.replace('-', "") },
            "text": SCRIPT,
            "fileId": "fcmR3XADNLgJ1ByKhqcC5Z",
            "uuid": SCRIPT,
            "__id__": 123
        },
        { "__type__": "cc.Node", "_name": IMAGE }
    ]);
    let body = format!("\u{feff}{data}\r\n");
    write(&folder.join("World.scene"), &body);
    write(&folder.join("Notes.json"), &body);
    let marker = format!(r#"{{  "__uuid__" : "{SCRIPT}", "decimal": 0.123456789123456789, "id":"{SCRIPT}" }}"#);
    write(&folder.join("Panel.prefab"), &marker);
    file_ops::copy(&folder, &to).unwrap();
    assert_eq!(fs::read_to_string(folder.join("World.scene")).unwrap(), body);
    assert_eq!(fs::read_to_string(to.join("Notes.json")).unwrap(), body);
    assert_eq!(fs::read(&script).unwrap(), fs::read(to.join("Code.ts")).unwrap());
    assert_eq!(fs::read(&image).unwrap(), fs::read(to.join("Icon.png")).unwrap());
    assert_ne!(read(&meta(&to))["uuid"], GROUP);
    let new_script = read(&meta(&to.join("Code.ts")))["uuid"].as_str().unwrap().to_owned();
    let image_meta = read(&meta(&to.join("Icon.png")));
    let new_image = image_meta["uuid"].as_str().unwrap();
    assert_ne!(new_image, IMAGE);
    assert_ne!(new_script, SCRIPT);
    assert_ne!(image_meta["subMetas"]["frame"]["uuid"], SUB);
    assert_eq!(image_meta["subMetas"]["6c48a"]["uuid"], format!("{new_image}@6c48a"));
    assert_eq!(image_meta["subMetas"]["6c48a"]["id"], "6c48a");
    assert_eq!(image_meta["subMetas"]["6c48a"]["userData"]["imageUuidOrDatabaseUri"], new_image);
    assert_eq!(image_meta["subMetas"]["frame"]["rawTextureUuid"], new_image);
    assert_eq!(image_meta["userData"]["redirect"], format!("{new_image}@6c48a"));
    assert_eq!(image_meta["userData"]["description"], IMAGE);
    assert_eq!(image_meta["userData"]["uuid"], SCRIPT);
    let copied = fs::read_to_string(to.join("World.scene")).unwrap();
    assert!(copied.starts_with('\u{feff}') && copied.ends_with("\r\n"));
    let scene: Value = serde_json::from_str(copied.trim_start_matches('\u{feff}')).unwrap();
    let component = &scene[0];
    assert_eq!(expand(component["__type__"].as_str().unwrap()), new_script);
    let (short, suffix) = component["asset"]["__uuid__"].as_str().unwrap().split_once('@').unwrap();
    assert_eq!(expand(short), new_script);
    assert_eq!(suffix, "a12");
    assert_eq!(component["image"]["__uuid__"], format!("{new_image}@6c48a"));
    assert_eq!(component["sub"]["__uuid__"], image_meta["subMetas"]["frame"]["uuid"]);
    assert_eq!(component["raw"]["__uuid__"], new_script);
    assert_eq!(component["short"]["__uuid__"], new_script.replace('-', ""));
    for field in ["text", "fileId", "uuid", "__id__", "external"] {
        assert_eq!(component[field], data[0][field]);
    }
    assert_eq!(scene[1], data[1]);
    assert_eq!(fs::read_to_string(to.join("Panel.prefab")).unwrap(), marker.replacen(SCRIPT, &new_script, 1));
}

#[test]
fn invalid_or_ambiguous_copies_leave_no_partial_target() {
    let tmp = project();
    let root = tmp.path();
    let src = asset(root, "Group/Object.prefab", SCRIPT, "{}");
    let folder = src.parent().unwrap();
    let dst = root.join("assets/Duplicate");
    let reject = || {
        assert!(file_ops::copy(folder, &dst).is_err());
        assert!(!dst.exists() && !meta(&dst).exists());
        assert!(src.exists() && meta(&src).exists());
    };
    for invalid in [
        "not JSON".to_owned(),
        "{}".to_owned(),
        r#"{"uuid":"not-a-uuid"}"#.to_owned(),
        format!(r#"{{"uuid":"{SCRIPT}","uuid":"{IMAGE}"}}"#),
        json!({"uuid": SCRIPT, "subMetas":{"child":{"uuid":format!("{IMAGE}@orphan")}}}).to_string(),
        json!({"uuid": SCRIPT, "subMetas":{"child":{"uuid":SCRIPT}}}).to_string(),
    ] {
        write(&meta(&src), invalid);
        reject();
    }
    write(&meta(&src), json!({"uuid":SCRIPT}).to_string());
    for invalid in ["[1,2,3]", "not JSON", r#"{"__uuid__":"1","__uuid__":"2"}"#] {
        write(&src, invalid);
        reject();
    }
    write(&src, [255, 0, 1]);
    reject();
    write(&src, "{}");
    let orphan = folder.join("Other.meta");
    write(&orphan, json!({"uuid":IMAGE}).to_string());
    reject();
    fs::remove_file(orphan).unwrap();
    asset(root, "Group/Duplicate.ts", SCRIPT, "");
    reject();
}

#[test]
fn crossing_engine_boundaries_is_rejected_before_asset_changes() {
    let tmp = project();
    let src = asset(tmp.path(), "Example.ts", SCRIPT, "code");
    let other = tempfile::tempdir().unwrap();
    fs::create_dir(other.path().join("Assets")).unwrap();
    write(&other.path().join(crate::unity::VERSION_FILE), "m_EditorVersion: 6000.0.1f1");
    let dest = other.path().join("Assets/Example.ts");
    assert!(file_ops::copy(&src, &dest).is_err());
    assert!(file_ops::rename(&src, &dest).is_err());
    let edit = WorkspaceEdit {
        files: vec![FileEdit::Rename { from: src.clone().into(), to: dest.clone().into() }],
        ..Default::default()
    };
    assert!(documents().apply_workspace_edit(&edit).is_err());
    assert!(src.exists() && meta(&src).exists());
    assert!(!dest.exists() && !meta(&dest).exists());
}

#[test]
fn binary_deletion_undo_never_splits_the_pair_or_overwrites_a_replacement() {
    let tmp = project();
    let root = tmp.path();
    let texture = asset(root, "Icon.png", IMAGE, [0, 255, 33, 100]);
    let paths = file_ops::deletion_paths(&texture).unwrap();
    let history = LocalHistory::open(&root.join(".history"), root).unwrap();
    let incomplete = history.capture_deletion_undo(&paths, 1);
    let undo = history.capture_deletion_undo(&paths, 10);
    file_ops::delete_permanently(&texture).unwrap();
    assert_eq!(history.restore_deletion_undo(incomplete).len(), 2);
    assert!(!texture.exists() && !meta(&texture).exists());
    write(&meta(&texture), "another asset");
    assert_eq!(history.restore_deletion_undo(undo.clone()).len(), 2);
    assert_eq!(fs::read_to_string(meta(&texture)).unwrap(), "another asset");
    assert!(!texture.exists());
    fs::remove_file(meta(&texture)).unwrap();
    write(&texture, "replacement");
    assert_eq!(history.restore_deletion_undo(undo.clone()).len(), 2);
    assert_eq!(fs::read_to_string(&texture).unwrap(), "replacement");
    assert!(!meta(&texture).exists());
    fs::remove_file(&texture).unwrap();
    assert!(history.restore_deletion_undo(undo).is_empty());
    assert_eq!(fs::read(&texture).unwrap(), [0, 255, 33, 100]);
    assert_eq!(read(&meta(&texture))["uuid"], IMAGE);
}

#[test]
fn directory_history_recovers_empty_children_and_old_ids_without_regenerating() {
    let tmp = project();
    let root = tmp.path();
    let child = asset(root, "Folder/Nested/File.ts", SCRIPT, "text");
    let folder = root.join("assets/Folder");
    let empty = folder.join("Empty");
    fs::create_dir(&empty).unwrap();
    write(&meta(&folder), json!({"uuid":GROUP}).to_string());
    let history = LocalHistory::open(&root.join(".history"), root).unwrap();
    let undo = history.capture_deletion_undo(&file_ops::deletion_paths(&folder).unwrap(), 20);
    file_ops::delete_permanently(&folder).unwrap();
    assert!(!folder.exists() && !meta(&folder).exists());
    assert!(history.restore_deletion_undo(undo).is_empty());
    assert!(empty.is_dir() && child.exists());
    assert_eq!(read(&meta(&folder))["uuid"], GROUP);
    assert_eq!(read(&meta(&child))["uuid"], SCRIPT);
}

#[test]
fn compressed_metadata_and_references_use_one_identity() {
    let tmp = project();
    let src = asset(
        tmp.path(),
        "Code.prefab",
        "fcmR3XADNLgJ1ByKhqcC5Z",
        json!({
            "__type__":"fc9913XADNLgJ1ByKhqcC5Z", "self":{"__uuid__": SCRIPT}, "name": SCRIPT
        })
        .to_string(),
    );
    let to = src.with_file_name("Copy.prefab");
    file_ops::copy(&src, &to).unwrap();
    let new = expand(read(&meta(&to))["uuid"].as_str().unwrap());
    let copied = read(&to);
    assert_ne!(new, SCRIPT);
    assert_eq!(expand(copied["__type__"].as_str().unwrap()), new);
    assert_eq!(copied["self"]["__uuid__"], new);
    assert_eq!(copied["name"], SCRIPT);
}

#[test]
fn unrelated_external_metadata_and_parent_traversal_are_never_moved() {
    let tmp = project();
    let root = tmp.path();
    let src = root.join("extensions/Example.ts");
    write(&src, "untouched");
    write(&meta(&src), "unrelated");
    let to = root.join("assets/Copy.ts");
    assert!(file_ops::rename(&src, &to).is_err());
    assert!(file_ops::copy(&src, &to).is_err());
    assert!(file_ops::rename(&root.join("assets/../extensions/Example.ts"), &to).is_err());
    assert_eq!(fs::read_to_string(&src).unwrap(), "untouched");
    assert_eq!(fs::read_to_string(meta(&src)).unwrap(), "unrelated");
    assert!(!to.exists() && !meta(&to).exists());
}

#[test]
fn linked_unity_samples_cannot_acquire_cocos_rules() {
    let tmp = tempfile::tempdir().unwrap();
    write(&tmp.path().join(crate::unity::VERSION_FILE), "m_EditorVersion: 6000.0.1f1");
    let nested = tmp.path().join("Assets/Sample");
    creator(&nested);
    let aliases = tempfile::tempdir().unwrap();
    let alias = aliases.path().join("sample");
    assets::dir_link(&nested, &alias);
    assert!(!is_project(&alias));
    assert!(!assets::is_cocos_asset(&alias.join("assets")));
}

#[test]
fn internal_links_in_asset_trees_or_staging_are_rejected_before_changes() {
    for staging in [true, false] {
        let tmp = project();
        let root = tmp.path();
        let outside = tempfile::tempdir().unwrap();
        let sentinel = outside.path().join("sentinel");
        write(&sentinel, "private");
        let src = asset(root, "Group/Script.ts", SCRIPT, "source");
        let folder = src.parent().unwrap();
        let to = root.join("assets/Copy");
        let link = if staging { root.join("library") } else { folder.join("Linked") };
        assets::dir_link(outside.path(), &link);
        assert!(file_ops::copy(folder, &to).is_err());
        assert!(file_ops::delete_permanently(folder).is_err());
        if !staging {
            assert!(file_ops::rename(&src, &link.join("Script.ts")).is_err());
            let edit = WorkspaceEdit {
                files: vec![FileEdit::Delete { path: folder.into(), recursive: true }],
                ..Default::default()
            };
            assert!(documents().apply_workspace_edit(&edit).is_err());
        }
        assert_eq!(fs::read_to_string(&sentinel).unwrap(), "private");
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 1);
        assert!(src.exists() && meta(&src).exists() && !to.exists());
    }
}

#[test]
fn importing_a_staging_ancestor_does_not_copy_the_transaction_into_itself() {
    let tmp = project();
    let root = tmp.path();
    let stage = root.join(&config().staging_directory);
    let library = stage.parent().unwrap().parent().unwrap();
    let to = root.join("assets/Backup");
    write(&library.join("keep.txt"), "original");
    for source in [library, stage.parent().unwrap(), &stage] {
        let error = file_ops::copy(source, &to).unwrap_err();
        assert!(error.message.contains("staging directory"), "{error}");
        assert!(!to.exists() && !meta(&to).exists());
        assert_eq!(fs::read_dir(&stage).unwrap().count(), 0);
    }
    assert_eq!(fs::read_to_string(library.join("keep.txt")).unwrap(), "original");
}

#[test]
fn losing_the_manifest_before_undo_never_restores_stale_metadata() {
    let tmp = project();
    let root = tmp.path();
    let src = asset(root, "Code.ts", SCRIPT, "before");
    write(&meta(&src), json!({"ver":"4.0.24","importer":"typescript","uuid":SCRIPT,"subMetas":{}}).to_string());
    let history = LocalHistory::open(&root.join(".history"), root).unwrap();
    let undo = history.capture_deletion_undo(&file_ops::deletion_paths(&src).unwrap(), 10);
    file_ops::delete_permanently(&src).unwrap();
    fs::remove_file(root.join("package.json")).unwrap();
    assert!(!is_project(root));
    write(&src, "replacement");
    assert_eq!(history.restore_deletion_undo(undo.clone()).len(), 2);
    assert_eq!(fs::read_to_string(&src).unwrap(), "replacement");
    assert!(!meta(&src).exists());
    fs::remove_file(&src).unwrap();
    assert_eq!(history.restore_deletion_undo(undo.clone()).len(), 2);
    assert!(!src.exists() && !meta(&src).exists());
    creator(root);
    write(&root.join(crate::unity::VERSION_FILE), "m_EditorVersion: 6000.0.1f1");
    assert_eq!(history.restore_deletion_undo(undo.clone()).len(), 2);
    assert!(!src.exists() && !meta(&src).exists());
    fs::remove_file(root.join(crate::unity::VERSION_FILE)).unwrap();
    assert!(history.restore_deletion_undo(undo).is_empty());
    assert_eq!(fs::read_to_string(&src).unwrap(), "before");
    assert_eq!(read(&meta(&src))["uuid"], SCRIPT);
}

#[test]
fn skipped_large_assets_never_restore_metadata_after_a_project_change() {
    for metadata in [json!({"ver":"1.0.0","importer":"image","uuid":IMAGE,"subMetas":{}}), json!({"uuid":IMAGE})] {
        let tmp = project();
        let root = tmp.path();
        let src = asset(root, "Large.png", IMAGE, vec![0u8; 2 * 1024 * 1024 + 1]);
        let sidecar = meta(&src);
        write(&sidecar, metadata.to_string());
        let history = LocalHistory::open(&root.join(".history"), root).unwrap();
        let paths = file_ops::deletion_paths(&src).unwrap();
        let undo = history.capture_deletion_undo(&paths, 10);
        file_ops::delete_permanently(&src).unwrap();

        let check = || {
            let skipped = history.restore_deletion_undo(undo.clone());
            assert_eq!(skipped.len(), 2);
            assert!(paths.iter().all(|path| skipped.iter().any(|item| item.0 == *path)));
            assert!(!sidecar.exists());
        };
        fs::remove_file(root.join("package.json")).unwrap();
        check();
        assert!(!src.exists());
        write(&src, "replacement");
        check();
        creator(root);
        write(&root.join(crate::unity::VERSION_FILE), "m_EditorVersion: 6000.0.1f1");
        check();
        assert_eq!(fs::read_to_string(&src).unwrap(), "replacement");
    }
}
